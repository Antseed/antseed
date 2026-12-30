import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress, ZeroHash } from 'ethers'
import { VERIFIER_VERDICT, modelHash, serviceHash, type VerifierVerdict } from '@antseed/node/payments'
import type { ReportEvent } from './pending-confirmations.js'
import { alreadyOnChainFilter, ownReportFinishedAt, type AlreadyOnChain, type DeltaCandidate, type RecordedStatus, type RevocationPoint } from './submission-delta.js'

const A = getAddress('0x00000000000000000000000000000000000000a1')
const B = getAddress('0x00000000000000000000000000000000000000b2')
const EPOCH = 7n
const MODEL = modelHash('model-a')
const SERVICE = serviceHash('model-a')
const { SAME, DIFF, UNDETERMINED } = VERIFIER_VERDICT
const QUESTIONS = 1
const RANDOMNESS = 2
/** Block timestamps are the block number times 100. */
const timeOf = (block: number): number => block * 100

let logIndex = 0
function report(auditor: string, verdict: VerifierVerdict, block: number, options: { round?: number; flags?: number; agentId?: bigint } = {}): ReportEvent {
  logIndex += 1
  return {
    agentId: options.agentId ?? 1n, serviceHash: SERVICE, auditor, modelHash: MODEL, verdict, round: options.round ?? 0, reports: 1,
    required: verdict === SAME ? 1 : 2, blockNumber: block, logIndex, transactionHash: `0x${block}`,
    checkFlags: options.flags ?? (verdict === DIFF ? QUESTIONS : 0),
  }
}

const candidate = (verdict: VerifierVerdict, auditedAt: number, options: Partial<DeltaCandidate> = {}): DeltaCandidate => ({
  agentId: 1n, serviceHash: SERVICE, verdict, auditedAt, flags: verdict === DIFF ? QUESTIONS : 0, ...options,
})

const recorded = (verdict: VerifierVerdict, updatedAt: number, options: Partial<RecordedStatus> = {}): RecordedStatus => ({
  modelHash: MODEL, verdict, epoch: EPOCH, flags: verdict === DIFF ? QUESTIONS : 0, updatedAt, ...options,
})

function filterFor(events: ReportEvent[], chain: {
  round?: number; status?: RecordedStatus; auditTimes?: Record<string, number>; revocations?: RevocationPoint[]
} = {}): (...candidates: DeltaCandidate[]) => Promise<AlreadyOnChain[]> {
  const filter = alreadyOnChainFilter({
    events, auditor: A, epoch: EPOCH,
    ...(chain.revocations ? { revocations: chain.revocations } : {}),
    reader: {
      reportRound: async () => chain.round ?? 0,
      recordedStatus: async () => chain.status ?? { modelHash: ZeroHash, verdict: VERIFIER_VERDICT.NONE as VerifierVerdict, epoch: 0n, flags: 0, updatedAt: 0 },
      blockTimestamp: async (block) => timeOf(block),
    },
    reportedAuditTime: async (own) => chain.auditTimes?.[own.transactionHash!] ?? null,
  })
  return (...candidates) => filter(MODEL, candidates)
}

test('a result this auditor already reported in the current round is left out', async () => {
  assert.deepEqual(await filterFor([report(A, DIFF, 10)])(candidate(DIFF, timeOf(99))), [true], 'a waiting DIFF 1/2 is not sent again')
})

test('another verdict is sent only from an audit newer than this auditor\'s own report', async () => {
  const filter = filterFor([report(A, DIFF, 10)])
  assert.deepEqual(await filter(candidate(SAME, timeOf(10) + 1)), [false])
  assert.deepEqual(await filter(candidate(SAME, timeOf(10))), ['superseded'])
  assert.deepEqual(await filter(candidate(SAME, timeOf(10) - 1)), ['superseded'], 'an older audit never replaces a newer DIFF with a SAME')
  // Other checks are another report too.
  assert.deepEqual(await filter(candidate(DIFF, timeOf(10) - 1, { flags: RANDOMNESS })), ['superseded'])
  assert.deepEqual(await filter(candidate(DIFF, timeOf(10) + 1, { flags: QUESTIONS | RANDOMNESS })), [false])
})

test('the ledger\'s finish time orders an audit made between the reported one and its block', async () => {
  const filter = filterFor([report(A, DIFF, 10)], { auditTimes: { '0x10': 500 } })
  assert.deepEqual(await filter(candidate(SAME, 600)), [false])
  assert.deepEqual(await filter(candidate(SAME, 500)), ['superseded'])
})

test('a verdict the service already records this epoch is not reported again by an auditor that has no report', async () => {
  for (const verdict of [SAME, DIFF, UNDETERMINED]) {
    const status = recorded(verdict, 1_000)
    const filter = filterFor([report(B, verdict, 10)], { round: 1, status })
    assert.deepEqual(await filter(candidate(verdict, 900)), [true], `verdict ${verdict}`)
    assert.deepEqual(await filter(candidate(verdict, 1_000)), [true])
    assert.deepEqual(await filter(candidate(verdict, 1_001)), [false], 'a strictly newer audit goes out')
  }
  // Not the same record: another model, an earlier epoch, another verdict, or a check the record does not have.
  const others: RecordedStatus[] = [
    recorded(DIFF, 1_000, { modelHash: modelHash('model-b') }), recorded(DIFF, 1_000, { epoch: 6n }), recorded(SAME, 1_000), recorded(DIFF, 1_000, { flags: RANDOMNESS }),
  ]
  for (const status of others) assert.deepEqual(await filterFor([], { status })(candidate(DIFF, 900)), [false])
})

test('after a confirmed DIFF moved the round, the same DIFF is sent only from an audit newer than the record', async () => {
  const filter = filterFor([report(A, DIFF, 10), report(B, DIFF, 11)], { round: 1, status: recorded(DIFF, timeOf(11)) })
  assert.deepEqual(await filter(candidate(DIFF, timeOf(9))), [true])
  assert.deepEqual(await filter(candidate(DIFF, timeOf(10) + 1)), [true], 'newer than the report, not than the record')
  assert.deepEqual(await filter(candidate(DIFF, timeOf(11) + 1)), [false])
})

test('a report dropped by a revocation is sent again, one the verdict changed after is not', async () => {
  // The round moved and nothing was recorded since the report: it was dropped, not outvoted.
  const status = recorded(SAME, timeOf(5), { epoch: 6n })
  assert.deepEqual(await filterFor([report(A, DIFF, 10)], { round: 1, status })(candidate(DIFF, timeOf(9))), [false])
  // The verdict changed after the report: the old support is not carried over.
  const cleared = recorded(VERIFIER_VERDICT.NONE as VerifierVerdict, timeOf(12), { epoch: 0n })
  const filter = filterFor([report(A, DIFF, 10)], { round: 1, status: cleared })
  assert.deepEqual(await filter(candidate(DIFF, timeOf(9))), [true])
  assert.deepEqual(await filter(candidate(DIFF, timeOf(13))), [false])
})

test('a DIFF recorded again this epoch can move the round without changing, so it is no revocation unless an AuditorRolesSet revocation happened after the report', async () => {
  const status = recorded(DIFF, timeOf(5))
  assert.deepEqual(await filterFor([report(A, SAME, 10)], { round: 1, status })(candidate(SAME, timeOf(9))), [true])
  // When an actual role revocation occurred after our report at block 10, our unchanged SAME must be resent!
  assert.deepEqual(
    await filterFor([report(A, SAME, 10)], { round: 1, status, revocations: [{ blockNumber: 11, logIndex: 0 }] })(candidate(SAME, timeOf(9))),
    [false],
  )
  // A revocation BEFORE our report does not prove our report was dropped.
  assert.deepEqual(
    await filterFor([report(A, SAME, 10)], { round: 1, status, revocations: [{ blockNumber: 9, logIndex: 0 }] })(candidate(SAME, timeOf(9))),
    [true],
  )
})

test('a DIFF that a revocation dropped is sent again after an UNDETERMINED was recorded with it, but not after a SAME', async () => {
  const own = report(A, DIFF, 10)
  const undecided = report(B, UNDETERMINED, 10)
  const answer = async (events: ReportEvent[], revocations: RevocationPoint[]) => (
    await filterFor(events, { round: 1, status: recorded(UNDETERMINED, timeOf(10)), revocations })(candidate(DIFF, timeOf(9)))
  )[0]
  assert.equal(await answer([own, undecided], [{ blockNumber: 11, logIndex: 0 }]), false)
  assert.equal(await answer([own, undecided], []), true, 'no revocation')
  assert.equal(await answer([own, report(B, SAME, 11), report(B, UNDETERMINED, 12)], [{ blockNumber: 13, logIndex: 0 }]), true, 'a SAME outvoted it')
})

test('answers follow the candidates, and other sellers are independent', async () => {
  const filter = filterFor([report(A, DIFF, 10), report(A, SAME, 10, { agentId: 3n })])
  assert.deepEqual(await filter(candidate(DIFF, 1), candidate(DIFF, 1, { agentId: 2n }), candidate(SAME, 1, { agentId: 3n })), [true, false, true])
})

test('an unknown ledger time never orders a report: the block time stands in', async () => {
  const own = { verdict: DIFF, round: 0, blockNumber: 10, logIndex: 0 }
  for (const time of [null, 0, Number.NaN]) assert.equal(await ownReportFinishedAt(own, async () => time, { blockTimestamp: async () => 1_000 }), 1_000)
  assert.equal(await ownReportFinishedAt(own, async () => 900, { blockTimestamp: async () => 1_000 }), 900)
})

test('a DIFF whose check the live DIFF never took in is sent again once the round moved', async () => {
  // The questions are recorded since block 5. This auditor flagged randomness at block 10, then the round moved: on a
  // revocation, or on another check merged into the live DIFF, which leaves `updatedAt` as it was.
  const own = [report(A, DIFF, 10, { round: 1, flags: RANDOMNESS })]
  const row = candidate(DIFF, timeOf(9), { flags: RANDOMNESS })
  const OTHER_CHECK = 1 << 2
  const after = (round: number, status: RecordedStatus) => filterFor(own, { round, status })(row)
  assert.deepEqual(await after(2, recorded(DIFF, timeOf(5))), [false], 'a revocation')
  assert.deepEqual(await after(2, recorded(DIFF, timeOf(5), { flags: QUESTIONS | OTHER_CHECK })), [false], 'another check merged')
  assert.deepEqual(await after(1, recorded(DIFF, timeOf(5))), [true], 'still counted in its round')
  assert.deepEqual(await after(2, recorded(DIFF, timeOf(5), { flags: QUESTIONS | RANDOMNESS })), [true], 'recorded with it')
  // Cleared after the report, and a new DIFF since: the old support is not carried over.
  assert.deepEqual(await after(4, recorded(DIFF, timeOf(12))), [true])
  assert.deepEqual(await after(3, recorded(SAME, timeOf(12))), [true])
})

test('an operator with two keys on one payout: the sibling key\'s standing report is its own, found on chain and never sent again', async () => {
  const sibling = getAddress('0x00000000000000000000000000000000000000a9')
  // A is the payout address; the report was sent by its other hot key.
  const sent = { ...report(sibling, DIFF, 10), reporter: A }
  assert.deepEqual(await filterFor([sent])(candidate(DIFF, timeOf(99))), [true], 'the waiting DIFF 1/2 is the operator\'s own')
  assert.deepEqual(await filterFor([sent])(candidate(SAME, timeOf(10) - 1)), ['superseded'], 'an older audit never replaces it')
  assert.deepEqual(await filterFor([sent])(candidate(SAME, timeOf(10) + 1)), [false], 'a newer one does')
  // Another operator's key with its own payout is another voter.
  assert.deepEqual(await filterFor([{ ...sent, reporter: B }])(candidate(DIFF, timeOf(99))), [false])
  // Without the field (compat 5 evidence and events) the sending key is the voter.
  assert.deepEqual(await filterFor([report(sibling, DIFF, 10)])(candidate(DIFF, timeOf(99))), [false])
})

test('a result only the auditor channel has yet is said to wait there, not to be on chain', async () => {
  const inChannel = report(A, DIFF, 1_000_000_000_050)
  assert.deepEqual(await filterFor([inChannel])(candidate(DIFF, timeOf(9))), ['in-channel'])
  assert.deepEqual(await filterFor([inChannel])(candidate(SAME, timeOf(9))), ['superseded'], 'another verdict is compared as ever')
  assert.deepEqual(await filterFor([report(A, DIFF, 10)])(candidate(DIFF, timeOf(9))), [true])
})
