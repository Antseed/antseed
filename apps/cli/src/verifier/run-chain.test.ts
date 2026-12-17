import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import {
  AUDITOR_ROLE, BILLING_CHECK, BILLING_VERDICT, KBF_V2_VERDICT, billingFlag, modelHash, serviceHash,
  type ServiceBillingAuditedEvent, type V2ModelAuditedEvent, type VerificationV2Suite,
} from '@antseed/node/payments'
import { epochReports, pendingConfirmations } from './pending-confirmations.js'
import {
  filterBillingServiceAuditsByEpoch, queryBillingServiceAuditsForEpoch,
  v2CanAct, v2ReportSources, v2RevokedAuditors, v2RoleRoster, v2Roster,
} from './run-chain.js'

const A = getAddress('0x' + '3'.repeat(40))
const B = getAddress('0x' + '1'.repeat(40))
const C = getAddress('0x' + '2'.repeat(40))
const D = getAddress('0x' + '4'.repeat(40))
const MODEL = 'example-model'
const TX_A = '0x' + 'ab'.repeat(32)
const TX_B = '0x' + 'cd'.repeat(32)
const CLAIM_OVERCHARGE = billingFlag(BILLING_CHECK.CLAIM_OVERCHARGE)
const INPUT_OVERBILL = billingFlag(BILLING_CHECK.INPUT_OVERBILL)

function kbfEvent(auditor: string, verdict: number, agentId = 7n, blockNumber = 10, checks = verdict === KBF_V2_VERDICT.DIFF ? 1 : 0) {
  return {
    agentId, serviceHash: serviceHash(MODEL), auditor, modelHash: modelHash(MODEL), verdict, checks, round: 0n,
    reports: 1, required: 2, blockNumber, logIndex: 0, transactionHash: TX_A,
  }
}

function billingEvent(
  auditor: string,
  verdict: number,
  agentId = 7n,
  overrides: Partial<ServiceBillingAuditedEvent> = {},
): ServiceBillingAuditedEvent {
  return {
    agentId, serviceHash: serviceHash(MODEL), auditor, modelHash: modelHash(MODEL),
    verdict: verdict as ServiceBillingAuditedEvent['verdict'], faultFlags: 1, round: 0n,
    reports: 1, required: 2, blockNumber: 10, logIndex: 0, transactionHash: TX_A,
    ...overrides,
  }
}

function billingModelEvent(
  auditor: string,
  epoch: bigint,
  overrides: Partial<V2ModelAuditedEvent> = {},
): V2ModelAuditedEvent {
  return {
    modelHash: modelHash(MODEL), auditor, epoch,
    evidenceHash: '0x' + 'ef'.repeat(32), evidenceUri: 'ipfs://bafytest', resultCount: 1,
    blockNumber: 10, logIndex: 1, transactionHash: TX_A,
    ...overrides,
  }
}

function fakeSuite(input: {
  kbf?: ReturnType<typeof kbfEvent>[]
  billing?: ServiceBillingAuditedEvent[]
  billingModels?: V2ModelAuditedEvent[]
  observeChecks?: number
  roles?: Map<string, number>
  suspended?: string[]
  suspendedByRole?: Map<string, number>
} = {}) {
  const roundsAt: bigint[] = []
  const roles = input.roles ?? new Map([[A, AUDITOR_ROLE.KBF], [B, AUDITOR_ROLE.BILLING], [C, AUDITOR_ROLE.KBF | AUDITOR_ROLE.BILLING]])
  const listed = [...roles.keys()]
  const defaultBillingModels = (input.billing ?? []).map((entry) => billingModelEvent(entry.auditor, 9n, {
    blockNumber: entry.blockNumber,
    logIndex: entry.logIndex + 1,
    transactionHash: entry.transactionHash,
    modelHash: entry.modelHash,
  }))
  const suite = {
    provider: {},
    addresses: { kbfAuditsV2: '0x' + '0a'.repeat(20), billingAudits: '0x' + '0b'.repeat(20) },
    auditorRegistry: {
      // As the contract: an auditor holding every bit of the mask.
      rosterAt: async (_epoch: bigint, mask: number) => {
        assert.ok(mask === AUDITOR_ROLE.KBF || mask === AUDITOR_ROLE.BILLING, 'one role at a time')
        return listed.filter((auditor) => (roles.get(auditor)! & mask) === mask)
      },
      canActAt: async (auditor: string, _epoch: bigint, role: number) => {
        if ((roles.get(auditor) ?? 0) === 0 || ((roles.get(auditor) ?? 0) & role) !== role) return false
        if ((input.suspended ?? []).includes(auditor)) return false
        if (((input.suspendedByRole?.get(auditor) ?? 0) & role) !== 0) return false
        return true
      },
    },
    boundaries: { firstBlockAtOrAfter: async () => 5n, latestBlockNumber: async () => 20n },
    kbf: {
      deploymentBlock: 1,
      queryServiceAudits: async () => input.kbf ?? [],
      reportRound: async () => 0n,
      serviceStatus: async () => ({ verdict: KBF_V2_VERDICT.DIFF, epoch: 9n, modelHash: modelHash(MODEL), diffChecks: 1 << 1 }),
      requiredReports: async () => 2,
    },
    billing: {
      deploymentBlock: 1,
      observeChecks: async () => input.observeChecks ?? CLAIM_OVERCHARGE,
      queryServiceBillingAudits: async () => input.billing ?? [],
      queryBillingModelAudits: async (filter?: { epoch?: bigint }) => {
        const all = input.billingModels ?? defaultBillingModels
        return filter?.epoch !== undefined ? all.filter((entry) => entry.epoch === filter.epoch) : all
      },
      reportRoundAt: async (epoch: bigint) => { roundsAt.push(epoch); return 0n },
      serviceStatus: async () => ({
        verdict: BILLING_VERDICT.FAULT, epoch: 9n, modelHash: modelHash(MODEL), faultFlags: INPUT_OVERBILL, observedFlags: CLAIM_OVERCHARGE,
      }),
      requiredFaultReports: async () => 2,
    },
  } as unknown as VerificationV2Suite
  return { suite, roundsAt }
}

test('the V2 roster joins the registry\'s KBF and billing auditors, sorted, and a suspended one is revoked', async () => {
  const { suite } = fakeSuite({ suspended: [C] })
  assert.deepEqual(await v2Roster(suite, 4n), [B, C, A])
  assert.deepEqual([...await v2RevokedAuditors(suite, 4n)], [C])
  assert.equal(await v2CanAct(suite, A, 4n), true)
  assert.equal(await v2CanAct(suite, C, 4n), false)
})

test('V2 confirmation sources filter candidates by module role and canActAt, skipping ineligible auditors', async () => {
  // Union roster sorted: [B (0x11.., billing only), C (0x22.., both), A (0x33.., KBF only)].
  // In epoch 6 (6 % 3 = 0), union rotation for MODEL is [B, C, A].
  // If A reports a KBF V2 DIFF, the union rotation's first candidate is B (billing only) — KBF must skip B and assign C!
  // If B reports a billing FAULT, A (KBF only) must be skipped and C assigned!
  const kbfOnly = A
  const billingOnly = B
  const both = C
  const { suite } = fakeSuite({
    kbf: [kbfEvent(kbfOnly, KBF_V2_VERDICT.DIFF, 7n, 10, 1 << 0)],
    billing: [billingEvent(billingOnly, BILLING_VERDICT.FAULT, 8n, { faultFlags: INPUT_OVERBILL })],
    billingModels: [billingModelEvent(billingOnly, 6n)],
  })
  assert.deepEqual(await v2Roster(suite, 6n), [billingOnly, both, kbfOnly], 'union roster stays intact for shared duties')

  const [kbf, billing] = v2ReportSources(suite, 6n)
  const kbfRoster = await kbf!.confirmationRoster()
  assert.deepEqual(kbfRoster.auditors, [both, kbfOnly], 'KBF excludes billing-only auditor')
  const kbfEvents = await kbf!.queryServiceAudits(null, null, 0, 'latest')
  const kbfPendingForBillingOnly = pendingConfirmations({
    reports: epochReports(kbfEvents), epoch: 6n, now: 10_000, auditor: billingOnly,
    auditors: kbfRoster.auditors, revoked: kbfRoster.revoked, auditedModels: [MODEL], blockTimestamps: new Map([[10, 9_000]]),
  })
  assert.equal(kbfPendingForBillingOnly[0]!.confirmer, both)
  assert.equal(kbfPendingForBillingOnly[0]!.mine, false, 'billing-only auditor is never assigned a KBF confirmation')
  const kbfPendingForEligible = pendingConfirmations({
    reports: epochReports(kbfEvents), epoch: 6n, now: 10_000, auditor: both,
    auditors: kbfRoster.auditors, revoked: kbfRoster.revoked, auditedModels: [MODEL], blockTimestamps: new Map([[10, 9_000]]),
  })
  assert.equal(kbfPendingForEligible[0]!.confirmer, both)
  assert.equal(kbfPendingForEligible[0]!.mine, true, 'eligible KBF auditor is assigned instead')

  const billingRoster = await billing!.confirmationRoster()
  assert.deepEqual(billingRoster.auditors, [billingOnly, both], 'billing excludes KBF-only auditor')
  const billingEvents = await billing!.queryServiceAudits(null, null, 0, 'latest')
  const billingPending = pendingConfirmations({
    reports: epochReports(billingEvents, { observationRequired: 2 }), epoch: 6n, now: 10_000, auditor: both,
    auditors: billingRoster.auditors, revoked: billingRoster.revoked, auditedModels: [MODEL], blockTimestamps: new Map([[10, 9_000]]),
  })
  assert.equal(billingPending[0]!.confirmer, both)
  assert.equal(billingPending[0]!.mine, true)

  // A role-holding auditor whose canActAt is false for that role is excluded and placed in revoked.
  const suspendedSuite = fakeSuite({
    roles: new Map([[A, AUDITOR_ROLE.KBF], [C, AUDITOR_ROLE.KBF | AUDITOR_ROLE.BILLING], [D, AUDITOR_ROLE.KBF]]),
    suspendedByRole: new Map([[C, AUDITOR_ROLE.KBF]]),
  }).suite
  const roleRoster = await v2RoleRoster(suspendedSuite, 6n, AUDITOR_ROLE.KBF)
  assert.deepEqual(roleRoster.auditors, [A, D])
  assert.deepEqual([...roleRoster.revoked], [C])
})

test('a 1-of-2 KBF V2 DIFF and a 1-of-2 billing FAULT each wait for this auditor\'s confirmation', async () => {
  const { suite, roundsAt } = fakeSuite({
    kbf: [kbfEvent(A, KBF_V2_VERDICT.DIFF, 7n, 10, 1 << 1)],
    billing: [billingEvent(B, BILLING_VERDICT.FAULT, 8n, { faultFlags: INPUT_OVERBILL })],
  })
  const [kbf, billing] = v2ReportSources(suite, 9n)
  assert.equal(kbf!.label, 'KBF V2')
  assert.equal(billing!.label, 'billing')
  assert.equal(await kbf!.requiredDiffReports(), 2)
  assert.equal(await billing!.requiredDiffReports(), 2, 'billing\'s requiredFaultReports, for a FAULT and an observation alike')

  const kbfEvents = await kbf!.queryServiceAudits(null, null, await kbf!.firstBlockAtOrAfter(0), 'latest')
  assert.equal(kbfEvents[0]!.verdict, 2)
  assert.equal(kbfEvents[0]!.checkFlags, 1 << 1, 'KBF V2 preserves its checks mask')
  const kbfPending = pendingConfirmations({
    reports: epochReports(kbfEvents), epoch: 9n, now: 10_000, auditor: C,
    auditors: (await kbf!.confirmationRoster()).auditors, auditedModels: [MODEL], blockTimestamps: new Map([[10, 9_000]]),
  })
  assert.equal(kbfPending.length, 1)
  assert.equal(kbfPending[0]!.agentId, 7n)
  assert.equal(kbfPending[0]!.waitingChecks, 1 << 1)
  assert.deepEqual(kbfPending[0]!.reporters, [A])

  const billingEvents = await billing!.queryServiceAudits(null, null, await billing!.firstBlockAtOrAfter(0), 'latest')
  assert.equal(billingEvents[0]!.verdict, 2)
  assert.equal(billingEvents[0]!.checkFlags, INPUT_OVERBILL)
  const billingPending = pendingConfirmations({
    reports: epochReports(billingEvents, { observationRequired: 2 }), epoch: 9n, now: 10_000, auditor: C,
    auditors: (await billing!.confirmationRoster()).auditors, auditedModels: [MODEL], blockTimestamps: new Map([[10, 9_000]]),
  })
  assert.equal(billingPending.length, 1)
  assert.equal(billingPending[0]!.agentId, 8n)
  assert.deepEqual(billingPending[0]!.reporters, [B])

  // Billing reads its report round at the audited epoch.
  await billing!.reportRound(8n, serviceHash(MODEL))
  assert.deepEqual(roundsAt, [9n])
  // The stored checks are the ones a waiting report is confirmed by: an observed bit is not a confirmed penalizing one.
  assert.deepEqual(await billing!.serviceStatusByHash(8n, serviceHash(MODEL)), { verdict: 2, epoch: 9n, flags: INPUT_OVERBILL, modelHash: modelHash(MODEL) })
  assert.deepEqual(await kbf!.serviceStatusByHash(7n, serviceHash(MODEL)), { verdict: 2, epoch: 9n, flags: 1 << 1, modelHash: modelHash(MODEL) })
})

test('billing splits observe-only bits on CLEAN, UNDETERMINED, and mixed FAULT alike using observeChecks()', async () => {
  const cleanObs = billingEvent(B, BILLING_VERDICT.CLEAN, 8n, { faultFlags: CLAIM_OVERCHARGE, required: 1, logIndex: 0, transactionHash: TX_A })
  const mixedFault = billingEvent(C, BILLING_VERDICT.FAULT, 9n, { faultFlags: INPUT_OVERBILL | CLAIM_OVERCHARGE, required: 2, logIndex: 0, transactionHash: TX_B })
  const { suite } = fakeSuite({
    billing: [cleanObs, mixedFault],
    observeChecks: CLAIM_OVERCHARGE,
  })
  const [, billing] = v2ReportSources(suite, 9n)
  const events = await billing!.queryServiceAudits(null, null, 0, 'latest')
  assert.deepEqual(events.map((entry) => [entry.agentId, entry.checkFlags, entry.observedFlags]), [
    [8n, 0, CLAIM_OVERCHARGE],
    [9n, INPUT_OVERBILL, CLAIM_OVERCHARGE],
  ])
  const pending = pendingConfirmations({
    reports: epochReports(events, { observationRequired: await billing!.requiredDiffReports() }), epoch: 9n, now: 10_000,
    auditor: B, auditors: [B, C], auditedModels: [MODEL], blockTimestamps: new Map([[10, 9_000]]),
  })
  const clean = pending.find((entry) => entry.agentId === 8n)
  assert.ok(clean, 'the observation on the CLEAN waits')
  assert.deepEqual([clean.waiting, clean.observing], [[], CLAIM_OVERCHARGE])
  const mixed = pending.find((entry) => entry.agentId === 9n)
  assert.ok(mixed, 'both the fault bit and observe-only bit on the mixed FAULT wait')
  assert.deepEqual([mixed.waitingChecks, mixed.observing], [INPUT_OVERBILL, CLAIM_OVERCHARGE])
})

test('epoch-scoped billing reader isolates interleaved grace-epoch E and current-epoch E+1 logs in the same block or same tx', async () => {
  // Same block (10), same round (0n):
  // - TX_A submits grace epoch 8n (agent 7)
  // - TX_B batches TWO submitBillingAudit calls in ONE tx: first epoch 8n (agent 8), then epoch 9n (agent 9 and agent 7)!
  const serviceEvents: ServiceBillingAuditedEvent[] = [
    billingEvent(B, BILLING_VERDICT.FAULT, 7n, { blockNumber: 10, logIndex: 1, transactionHash: TX_A, round: 0n, faultFlags: INPUT_OVERBILL }),
    billingEvent(C, BILLING_VERDICT.FAULT, 8n, { blockNumber: 10, logIndex: 10, transactionHash: TX_B, round: 0n, faultFlags: INPUT_OVERBILL }),
    billingEvent(C, BILLING_VERDICT.FAULT, 9n, { blockNumber: 10, logIndex: 12, transactionHash: TX_B, round: 0n, faultFlags: INPUT_OVERBILL }),
    billingEvent(C, BILLING_VERDICT.CLEAN, 7n, { blockNumber: 10, logIndex: 13, transactionHash: TX_B, round: 0n, faultFlags: 0, required: 1 }),
    // Orphan service log with no subsequent BillingModelAudited in its tx: must be dropped.
    billingEvent(C, BILLING_VERDICT.FAULT, 99n, { blockNumber: 10, logIndex: 20, transactionHash: TX_B, round: 0n, faultFlags: INPUT_OVERBILL }),
  ]
  const modelEvents: V2ModelAuditedEvent[] = [
    billingModelEvent(B, 8n, { blockNumber: 10, logIndex: 2, transactionHash: TX_A }),
    billingModelEvent(C, 8n, { blockNumber: 10, logIndex: 11, transactionHash: TX_B }),
    billingModelEvent(C, 9n, { blockNumber: 10, logIndex: 14, transactionHash: TX_B }),
  ]

  assert.deepEqual(
    filterBillingServiceAuditsByEpoch(serviceEvents, modelEvents, 8n).map((e) => [e.agentId, e.auditor, e.logIndex]),
    [[7n, B, 1], [8n, C, 10]],
  )
  assert.deepEqual(
    filterBillingServiceAuditsByEpoch(serviceEvents, modelEvents, 9n).map((e) => [e.agentId, e.auditor, e.logIndex]),
    [[9n, C, 12], [7n, C, 13]],
  )

  const { suite } = fakeSuite({ billing: serviceEvents, billingModels: modelEvents })
  const epoch8Events = await queryBillingServiceAuditsForEpoch(suite.billing, 8n, 0, 'latest')
  const epoch9Events = await queryBillingServiceAuditsForEpoch(suite.billing, 9n, 0, 'latest')
  assert.deepEqual(epoch8Events.map((e) => e.agentId), [7n, 8n])
  assert.deepEqual(epoch9Events.map((e) => e.agentId), [9n, 7n])

  // Confirmations planned for epoch 9n see ONLY epoch 9n's reports: B's epoch-8 FAULT on agent 7 never contaminates
  // C's epoch-9 CLEAN on agent 7 (no false dispute!), and agent 8 (epoch 8 only) never appears in epoch 9!
  const [, billing9] = v2ReportSources(suite, 9n)
  const pending9 = pendingConfirmations({
    reports: epochReports(await billing9!.queryServiceAudits(null, null, 0, 'latest'), { observationRequired: 2 }),
    epoch: 9n, now: 10_000, auditor: B, auditors: [B, C], auditedModels: [MODEL], blockTimestamps: new Map([[10, 9_000]]),
  })
  assert.deepEqual(pending9.map((entry) => entry.agentId), [9n])

  // Confirmations planned for epoch 8n see ONLY epoch 8n's reports (agents 7 and 8; never agent 9 or C's epoch-9 CLEAN).
  const [, billing8] = v2ReportSources(suite, 8n)
  const pending8 = pendingConfirmations({
    reports: epochReports(await billing8!.queryServiceAudits(null, null, 0, 'latest'), { observationRequired: 2 }),
    epoch: 8n, now: 10_000, auditor: B, auditors: [B, C], auditedModels: [MODEL], blockTimestamps: new Map([[10, 9_000]]),
  })
  assert.deepEqual(pending8.map((entry) => [entry.agentId, entry.disputed]), [[7n, false], [8n, false]])
})
