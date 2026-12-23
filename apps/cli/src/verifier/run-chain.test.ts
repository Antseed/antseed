import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { AUDITOR_ROLE, VERIFIER_VERDICT, modelHash, serviceHash, type VerificationV2Suite, type VerifierVerdict } from '@antseed/node/payments'
import { readModuleReports } from './module-reports.js'
import { UNKNOWN_AGENT } from './own-agents.test-support.js'
import { v2CanAct, v2Payouts, v2ReportSource, v2RevokedAuditors, v2Roster } from './run-chain.js'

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
  assert.deepEqual(await v2Roster(suite, 4n), [B, A])
  assert.deepEqual([...await v2RevokedAuditors(suite, 4n, [C, A, C])], [C])
  assert.deepEqual([await v2CanAct(suite, A, 4n), await v2CanAct(suite, C, 4n)], [true, false])
  assert.deepEqual([...await v2Payouts(fakeSuite({ payouts: new Map([[A, PAYOUT]]) }), 4n, [A, B])], [[A, PAYOUT], [B, B]])
})

test('KBF V2 is the one report source, and its events and statuses keep their check bits', async () => {
  const suite = fakeSuite({ events: [kbfEvent(A, VERIFIER_VERDICT.DIFF, 1 << 1, PAYOUT), kbfEvent(B, VERIFIER_VERDICT.SAME)] })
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
