import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { AUDITOR_ROLE, BILLING_VERDICT, KBF_V2_VERDICT, type VerificationV2Suite } from '@antseed/node/payments'
import { epochReports, pendingConfirmations } from './pending-confirmations.js'
import { v2CanAct, v2ReportSources, v2RevokedAuditors, v2Roster } from './run-chain.js'
import { modelHash } from '@antseed/node/payments'
import { serviceHash } from '@antseed/node/payments'

const A = getAddress('0x' + '3'.repeat(40))
const B = getAddress('0x' + '1'.repeat(40))
const C = getAddress('0x' + '2'.repeat(40))
const MODEL = 'example-model'

function event(auditor: string, verdict: number, agentId = 7n, blockNumber = 10) {
  return {
    agentId, serviceHash: serviceHash(MODEL), auditor, modelHash: modelHash(MODEL), verdict, round: 0n,
    reports: 1, required: 2, blockNumber, logIndex: 0, transactionHash: '0x' + 'ab'.repeat(32), faultFlags: 1,
  }
}

function fakeSuite(input: { kbf?: ReturnType<typeof event>[]; billing?: ReturnType<typeof event>[]; suspended?: string[] } = {}) {
  const roundsAt: bigint[] = []
  const suite = {
    provider: {},
    addresses: { kbfAuditsV2: '0x' + '0a'.repeat(20), billingAudits: '0x' + '0b'.repeat(20) },
    auditorRegistry: {
      // As the contract: an auditor holding every bit of the mask. A holds KBF only, B billing only, C both.
      rosterAt: async (_epoch: bigint, mask: number) => {
        assert.ok(mask === AUDITOR_ROLE.KBF || mask === AUDITOR_ROLE.BILLING, 'one role at a time')
        const roles = new Map([[A, AUDITOR_ROLE.KBF], [B, AUDITOR_ROLE.BILLING], [C, AUDITOR_ROLE.KBF | AUDITOR_ROLE.BILLING]])
        return [A, B, C].filter((auditor) => (roles.get(auditor)! & mask) === mask)
      },
      canActAt: async (auditor: string) => !(input.suspended ?? []).includes(auditor),
    },
    boundaries: { firstBlockAtOrAfter: async () => 5n, latestBlockNumber: async () => 20n },
    kbf: {
      deploymentBlock: 1,
      queryServiceAudits: async () => input.kbf ?? [],
      reportRound: async () => 0n,
      serviceStatus: async () => ({ verdict: KBF_V2_VERDICT.NONE, epoch: 0n }),
      requiredReports: async () => 2,
    },
    billing: {
      deploymentBlock: 1,
      queryServiceBillingAudits: async () => input.billing ?? [],
      reportRoundAt: async (epoch: bigint) => { roundsAt.push(epoch); return 0n },
      serviceStatus: async () => ({ verdict: BILLING_VERDICT.FAULT, epoch: 9n }),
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

test('a 1-of-2 KBF V2 DIFF and a 1-of-2 billing FAULT each wait for this auditor\'s confirmation', async () => {
  const { suite, roundsAt } = fakeSuite({
    kbf: [event(A, KBF_V2_VERDICT.DIFF, 7n)],
    billing: [event(A, BILLING_VERDICT.FAULT, 8n)],
  })
  const [kbf, billing] = v2ReportSources(suite, 9n)
  assert.equal(kbf!.label, 'KBF V2')
  assert.equal(billing!.label, 'billing')
  assert.equal(await kbf!.requiredDiffReports(), 2)
  assert.equal(await billing!.requiredDiffReports(), 2, 'billing\'s requiredFaultReports, for a FAULT and an observation alike')
  for (const [source, agentId] of [[kbf!, 7n], [billing!, 8n]] as const) {
    const events = await source.queryServiceAudits(null, null, await source.firstBlockAtOrAfter(0), 'latest')
    // A billing FAULT reads as the DIFF the confirmation planner waits on (both 2).
    assert.equal(events[0]!.verdict, 2)
    const pending = pendingConfirmations({
      reports: epochReports(events), epoch: 9n, now: 10_000, auditor: B, auditors: [A, B, C], auditedModels: [MODEL],
      blockTimestamps: new Map([[10, 9_000]]),
    })
    assert.equal(pending.length, 1)
    assert.equal(pending[0]!.agentId, agentId)
    assert.deepEqual(pending[0]!.reporters, [A])
  }
  // Billing reads its report round at the audited epoch.
  await billing!.reportRound(8n, serviceHash(MODEL))
  assert.deepEqual(roundsAt, [9n])
  assert.deepEqual(await billing!.serviceStatusByHash(8n, serviceHash(MODEL)), { verdict: 2, epoch: 9n })
})

test('the bits on a billing CLEAN or UNDETERMINED are observations that wait for a second auditor; a FAULT\'s are not', async () => {
  const observed = { ...event(A, BILLING_VERDICT.CLEAN, 8n), faultFlags: 1 << 3, required: 1 }
  const { suite } = fakeSuite({ billing: [observed, { ...event(C, BILLING_VERDICT.FAULT, 9n), faultFlags: 1 }] })
  const [, billing] = v2ReportSources(suite, 9n)
  const events = await billing!.queryServiceAudits(null, null, 0, 'latest')
  assert.deepEqual(events.map((entry) => entry.observedFlags), [1 << 3, 0])
  const pending = pendingConfirmations({
    reports: epochReports(events, { observationRequired: await billing!.requiredDiffReports() }), epoch: 9n, now: 10_000,
    auditor: B, auditors: [A, B, C], auditedModels: [MODEL], blockTimestamps: new Map([[10, 9_000]]),
  })
  const clean = pending.find((entry) => entry.agentId === 8n)
  assert.ok(clean, 'the observation on the CLEAN waits')
  assert.deepEqual([clean.waiting, clean.observing], [[], 1 << 3])
})
