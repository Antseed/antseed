import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { AUDITOR_ROLE, BILLING_CHECK, BILLING_VERDICT, VERIFIER_VERDICT, billingFlag, modelHash, serviceHash, type VerificationV2Suite, type VerifierVerdict } from '@antseed/node/payments'
import { readModuleReports } from './module-reports.js'
import { UNKNOWN_AGENT } from './own-agents.test-support.js'
import { v2BillingSource, v2CanAct, v2Payouts, v2ReportSource, v2ReportSources, v2RevokedAuditors, v2Rosters } from './run-chain.js'

const A = getAddress('0x' + '3'.repeat(40))
const B = getAddress('0x' + '1'.repeat(40))
const C = getAddress('0x' + '2'.repeat(40))
const PAYOUT = getAddress('0x' + '8'.repeat(40))
const MODEL = 'example-model'
const REPORTED_AT = 9_000

function kbfEvent(auditor: string, verdict: VerifierVerdict, checks = 0, reporter = auditor) {
  return {
    agentId: 7n, serviceHash: serviceHash(MODEL), auditor, reporter, modelHash: modelHash(MODEL), verdict, checks, round: 2n,
    reports: 1, required: 2, blockNumber: 10, logIndex: 0, transactionHash: '0x' + 'ab'.repeat(32),
  }
}

function fakeSuite(input: {
  events?: ReturnType<typeof kbfEvent>[]; roster?: string[]; payouts?: Map<string, string>; firstBlock?: bigint | null
  head?: bigint; serviceRanges?: Array<[number | undefined, number | 'latest' | undefined]>
  rolesEvents?: Array<{ auditor: string; roleMask: number; revocationNonce: bigint; blockNumber: number; logIndex: number; transactionHash: string }>
} = {}) {
  const roster = input.roster ?? [A, B, C]
  return {
    provider: { getBlock: async () => ({ timestamp: REPORTED_AT, hash: '0x' + '55'.repeat(32) }) },
    addresses: { kbfAuditsV2: '0x' + '0a'.repeat(20) },
    firstBlockAtOrAfter: async () => (input.firstBlock === undefined ? 5n : input.firstBlock),
    registry: { latestBlockNumber: async () => input.head ?? 20n },
    agentOwners: async (ids: readonly bigint[]) => ids.map(() => UNKNOWN_AGENT),
    auditorRegistry: {
      contractAddress: '0x' + '0b'.repeat(20),
      auditorsAt: async (_epoch: bigint, role: number) => { assert.equal(role, AUDITOR_ROLE.KBF); return roster },
      canActAt: async (auditor: string) => roster.includes(getAddress(auditor)),
      payoutOfAt: async (auditor: string) => input.payouts?.get(getAddress(auditor)) ?? auditor,
      queryAuditorRolesSet: async () => input.rolesEvents ?? [],
    },
    kbf: {
      deploymentBlock: 1,
      queryServiceAudits: async (_filter: unknown, from?: number, to?: number | 'latest') => {
        input.serviceRanges?.push([from, to])
        return input.events ?? []
      },
      reportRound: async () => 2n,
      serviceStatus: async () => ({ verdict: VERIFIER_VERDICT.DIFF, epoch: 9n, modelHash: modelHash(MODEL), diffChecks: 1 << 1, updatedAt: 77n }),
      requiredReports: async () => 2,
    },
  } as unknown as VerificationV2Suite
}

test('the roster is the auditors holding the KBF role, sorted; one that reported and lost it is revoked', async () => {
  const suite = fakeSuite({ roster: [A, B] })
  assert.deepEqual(await v2Rosters(suite, 4n), [[B, A]])
  assert.deepEqual([...await v2RevokedAuditors(suite, 4n, [C, A, C])], [C])
  assert.deepEqual([await v2CanAct(suite, A, 4n), await v2CanAct(suite, C, 4n)], [true, false])
  assert.deepEqual([...await v2Payouts(fakeSuite({ payouts: new Map([[A, PAYOUT]]) }), 4n, [A, B])], [[A, PAYOUT], [B, B]])
})

test('KBF V2\'s is the one report source without the billing audits, and its events and statuses keep their check bits', async () => {
  const suite = fakeSuite({ events: [kbfEvent(A, VERIFIER_VERDICT.DIFF, 1 << 1, PAYOUT), kbfEvent(B, VERIFIER_VERDICT.SAME)] })
  assert.deepEqual((await v2ReportSources(suite, 9n)).map((entry) => entry.label), ['KBF V2'])
  const source = v2ReportSource(suite, 9n)
  assert.equal(source.label, 'KBF V2')
  const events = await source.queryServiceAudits(0, 'latest')
  assert.deepEqual(events.map((event) => [event.auditor, event.reporter, event.round, event.checkFlags]), [[A, PAYOUT, 2, 1 << 1], [B, B, 2, 0]])
  assert.deepEqual(await source.serviceStatusByHash(7n, serviceHash(MODEL)), { verdict: VERIFIER_VERDICT.DIFF, epoch: 9n, flags: 1 << 1, modelHash: modelHash(MODEL) })
  assert.equal((await source.recordedStatus(7n, serviceHash(MODEL))).updatedAt, 77)
})

test('with no block since the epoch began, the scan starts past the head', async () => {
  assert.equal(await v2ReportSource(fakeSuite(), 9n).firstBlockAtOrAfter(0), 5)
  assert.equal(await v2ReportSource(fakeSuite({ firstBlock: null }), 9n).firstBlockAtOrAfter(0), 21)
  // A boundaries contract that cannot be read costs a search, not the run.
  const unread = { ...fakeSuite(), boundaries: { epochStartBlock: async () => { throw new Error('rpc down') } } } as unknown as VerificationV2Suite
  assert.equal(await v2ReportSource(unread, 9n).firstBlockAtOrAfter(0), 5)
})

test('a waiting DIFF is confirmed by the next operator, never the reporter\'s other key', async () => {
  // Epoch 9: the rotation over [B, C, A] starts at B. B and C share a payout address.
  const payouts = new Map([[B, PAYOUT], [C, PAYOUT]])
  const suite = fakeSuite({ events: [kbfEvent(B, VERIFIER_VERDICT.DIFF, 1, PAYOUT)], payouts })
  const mine = async (auditor: string) => (await readModuleReports(v2ReportSource(suite, 9n), {
    epoch: 9n, epochStartedAt: 0, now: REPORTED_AT + 60, auditor, auditedModels: [MODEL],
  })).pending.map((entry) => entry.mine)
  assert.deepEqual([await mine(A), await mine(B), await mine(C)], [[true], [false], [false]])
})

const INPUT = billingFlag(BILLING_CHECK.INPUT_OVERBILL)
const CLAIM = billingFlag(BILLING_CHECK.CLAIM_OVERCHARGE)

/** A submission to the billing audits: its service report, then the model event that names the epoch. */
function billingSubmission(auditor: string, epoch: bigint, transaction: number, faultFlags = INPUT, reporter = auditor) {
  const transactionHash = '0x' + transaction.toString(16).padStart(64, '0')
  const common = { auditor, modelHash: modelHash(MODEL), blockNumber: 10 + transaction, transactionHash }
  return {
    service: {
      ...common, agentId: 7n, serviceHash: serviceHash(MODEL), reporter, verdict: BILLING_VERDICT.FAULT, faultFlags, round: 2n, reports: 1, required: 2, logIndex: 0,
    },
    model: { ...common, epoch, evidenceHash: '0x' + '00'.repeat(32), evidenceUri: 'ipfs://example', resultCount: 1, logIndex: 1 },
  }
}

/** `fakeSuite` with the billing audits: A and C hold their role. `boundaries` knows the epoch's first block. */
function billingSuite(submissions: Array<ReturnType<typeof billingSubmission>>, payouts?: Map<string, string>) {
  const base = fakeSuite(payouts ? { payouts } : {}) as unknown as Record<string, object>
  const roles = new Map<number, string[]>([[AUDITOR_ROLE.KBF, [A, B]], [AUDITOR_ROLE.BILLING, [A, C]]])
  return {
    ...base,
    addresses: { kbfAuditsV2: '0x' + '0a'.repeat(20), billingAudits: '0x' + '0b'.repeat(20) },
    boundaries: { epochStartBlock: async (epoch: bigint) => (epoch === 9n ? 6n : 0n) },
    auditorRegistry: {
      ...base.auditorRegistry,
      auditorsAt: async (_epoch: bigint, role: number) => roles.get(role) ?? [],
      canActAt: async (auditor: string, _epoch: bigint, role: number) => (roles.get(role) ?? []).includes(getAddress(auditor)),
    },
    billing: {
      deploymentBlock: 3,
      observeChecks: async () => CLAIM,
      checkConfigs: async () => [1_000, 5_000, 5_000, 0, 5_000].map((penaltyBps, bit) => ({ enabled: true, penaltyBps, requiredReports: bit === 4 ? 1 : 2 })),
      latestBlockNumber: async () => 50n,
      queryServiceBillingAudits: async () => submissions.map((entry) => entry.service),
      queryBillingModelAudits: async (filter: { epoch?: bigint }) => submissions.map((entry) => entry.model)
        .filter((event) => filter.epoch === undefined || event.epoch === filter.epoch),
      reportRound: async () => 2n,
      serviceStatus: async () => ({ verdict: BILLING_VERDICT.FAULT, epoch: 9n, modelHash: modelHash(MODEL), faultFlags: INPUT, observedFlags: 0, updatedAt: 78n }),
    },
  } as unknown as VerificationV2Suite
}

test('the billing source reads the audited epoch\'s reports alone', async () => {
  const suite = billingSuite([billingSubmission(A, 9n, 1, INPUT | CLAIM, PAYOUT), billingSubmission(C, 8n, 2)])
  assert.deepEqual((await v2ReportSources(suite, 9n)).map((source) => source.label), ['KBF V2', 'billing'])
  const billing = v2BillingSource(suite, 9n)!
  const events = await billing.queryServiceAudits(0, 'latest')
  // Only epoch 9's, with its payout address, as a DIFF on the checks that have a penalty: an observe-only bit asks nobody.
  assert.deepEqual(events.map((event) => [event.auditor, event.reporter, event.verdict, event.checkFlags]), [[A, PAYOUT, VERIFIER_VERDICT.DIFF, INPUT]])
  assert.deepEqual((await v2BillingSource(suite, 8n)!.queryServiceAudits(0, 'latest')).map((event) => event.auditor), [C])
  assert.deepEqual([await billing.reportRound(7n, serviceHash(MODEL)), await billing.requiredDiffReports()], [2, 2])
  assert.equal((await billing.recordedStatus(7n, serviceHash(MODEL))).flags, INPUT | CLAIM, 'an observe-only bit counts as recorded')
})

test('an epoch\'s first block is the one the boundaries contract recorded, and searched for only until it is', async () => {
  const suite = billingSuite([])
  for (const source of await v2ReportSources(suite, 9n)) assert.equal(await source.firstBlockAtOrAfter(0), 6, source.label)
  // Epoch 8 is not recorded: the search answers (block 5).
  for (const source of await v2ReportSources(suite, 8n)) assert.equal(await source.firstBlockAtOrAfter(0), 5, source.label)
})

test('a waiting billing FAULT asks a holder of the billing role with another payout address', async () => {
  const pendingFor = async (suite: VerificationV2Suite, auditor: string) => (await readModuleReports(v2BillingSource(suite, 9n)!, {
    epoch: 9n, epochStartedAt: 0, now: REPORTED_AT + 60, auditor, auditedModels: [MODEL],
  })).pending.map((entry) => [entry.confirmer, entry.mine])
  const suite = billingSuite([billingSubmission(A, 9n, 1)])
  assert.deepEqual([await pendingFor(suite, C), await pendingFor(suite, B)], [[[C, true]], [[C, false]]], 'B holds only the KBF role')
  // A and C are one operator here: the contract counts them once, so nobody is asked.
  const shared = billingSuite([billingSubmission(A, 9n, 1, INPUT, PAYOUT)], new Map([[A, PAYOUT], [C, PAYOUT]]))
  assert.deepEqual(await pendingFor(shared, C), [[null, false]])
})

test('each contract\'s roster holds its own role, and the run\'s gate takes either; a source\'s revoked auditors lost its own', async () => {
  const suite = billingSuite([])
  assert.deepEqual(await v2Rosters(suite, 9n), [[B, A], [C, A]])
  assert.deepEqual([await v2CanAct(suite, B, 9n), await v2CanAct(suite, C, 9n), await v2CanAct(suite, PAYOUT, 9n)], [true, true, false])
  assert.deepEqual([...await v2ReportSource(suite, 9n).revokedAuditors([A, B, C])], [C])
  assert.deepEqual([...await v2BillingSource(suite, 9n)!.revokedAuditors([A, B, C])], [B])
})

test('a billing contract the owner took out asks for no work: no source, no roster, no auditor of its role alone', async () => {
  const suite = Object.assign(billingSuite([billingSubmission(A, 9n, 1)]), { billingAttached: async () => false })
  assert.deepEqual((await v2ReportSources(suite, 9n)).map((source) => source.label), ['KBF V2'])
  assert.deepEqual(await v2Rosters(suite, 9n), [[B, A]])
  assert.deepEqual([await v2CanAct(suite, A, 9n), await v2CanAct(suite, B, 9n), await v2CanAct(suite, C, 9n)], [true, true, false])
  // Unreadable: KBF V2 is planned for alone, and an auditor of the billing role alone is not taken for a removed one.
  const unreadable = Object.assign(billingSuite([billingSubmission(A, 9n, 1)]), { billingAttached: async () => { throw new Error('rpc down') } })
  assert.deepEqual((await v2ReportSources(unreadable, 9n)).map((source) => source.label), ['KBF V2'])
  assert.deepEqual(await v2Rosters(unreadable, 9n), [[B, A]])
  assert.equal(await v2CanAct(unreadable, A, 9n), true)
  await assert.rejects(v2CanAct(unreadable, C, 9n), /rpc down/)
})

test('v2ReportSource caches scanned ranges and only rescans the reorg tail on subsequent reads', async () => {
  const serviceRanges: Array<[number | undefined, number | 'latest' | undefined]> = []
  let head = 2_000n
  const suite = fakeSuite({
    events: [kbfEvent(A, VERIFIER_VERDICT.DIFF, 1, A)],
    head,
    serviceRanges,
    rolesEvents: [{ auditor: C, roleMask: 0, revocationNonce: 1n, blockNumber: 50, logIndex: 0, transactionHash: '0x' + 'cc'.repeat(32) }],
  })
  ;(suite.registry as unknown as { latestBlockNumber: () => Promise<bigint> }).latestBlockNumber = async () => head
  const source = v2ReportSource(suite, 9n)
  const first = await readModuleReports(source, { epoch: 9n, epochStartedAt: 0, now: REPORTED_AT + 60, auditor: B, auditedModels: [MODEL] })
  assert.deepEqual(first.revocations, [{ blockNumber: 50, logIndex: 0 }])
  assert.deepEqual(serviceRanges, [[5, 2_000]])
  head = 2_050n
  await readModuleReports(source, { epoch: 9n, epochStartedAt: 0, now: REPORTED_AT + 60, auditor: B, auditedModels: [MODEL] })
  assert.deepEqual(serviceRanges, [[5, 2_000], [1_401, 2_050]])
})
