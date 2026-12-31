import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import {
  VERIFIER_VERDICT,
  modelHash,
  serviceHash,
  type VerifierVerdict,
} from '@antseed/node/payments'
import { auditorRotationForModel, confirmationAssignments } from './audit-assignment.js'
import {
  CONFIRMATION_WINDOW_SECONDS,
  confirmationTargetsByModel,
  disputeKey,
  disputedSellers,
  dropSettledConfirmations,
  epochReports,
  firstConfirmationEnd,
  loadBlockTimestamps,
  loadEpochReports,
  localResultAnswersConfirmation,
  ownLatestReports,
  ownResultTallies,
  reportKey,
  pendingConfirmations,
  verdictTallies,
  waitingReportBlocks,
  auditableConfirmation,
  firstLookAnswersConfirmation,
  mergeConfirmationTargets,
  type ConfirmationTarget,
  type ReportEvent,
} from './pending-confirmations.js'
import { localConfirmationDecision, type AuditCheckId } from './audit-checks.js'

const A = getAddress('0x00000000000000000000000000000000000000a1')
const B = getAddress('0x00000000000000000000000000000000000000b2')
const C = getAddress('0x00000000000000000000000000000000000000c3')
const MODELS = ['model-a', 'model-b']
const D = getAddress('0x00000000000000000000000000000000000000d4')
const E = getAddress('0x00000000000000000000000000000000000000e5')
const STARTED = 1_000
const REPORT_BLOCK = 1
const REPORTED_AT = 1_100
/** While the first confirmer has its turn. */
const EARLY = REPORTED_AT + 60
/** The first second of the next auditor's turn. */
const LATE = REPORTED_AT + CONFIRMATION_WINDOW_SECONDS

let logIndex = 0
function audited(input: {
  auditor: string
  agentId?: bigint
  model?: string
  service?: string
  verdict: VerifierVerdict
  required?: number
  round?: number
  block?: number
  /** KBF V2 check bits a DIFF names. */
  checks?: number
  /** The payout address the report counts for, when it is not the sending key. */
  reporter?: string
}): ReportEvent {
  logIndex += 1
  return {
    ...(input.checks !== undefined ? { checkFlags: input.checks } : {}),
    ...(input.reporter !== undefined ? { reporter: input.reporter } : {}),
    agentId: input.agentId ?? 1n,
    serviceHash: serviceHash(input.service ?? input.model ?? 'model-a'),
    auditor: input.auditor,
    modelHash: modelHash(input.model ?? 'model-a'),
    verdict: input.verdict,
    round: input.round ?? 0,
    reports: 0,
    required: input.required ?? (input.verdict === VERIFIER_VERDICT.DIFF ? 2 : 1),
    blockNumber: input.block ?? REPORT_BLOCK,
    logIndex,
    transactionHash: '0x',
  }
}

function pendingFor(auditor: string, events: ReportEvent[], options: {
  epoch?: number; now?: number; auditors?: string[]; payoutByAuditor?: Map<string, string>
} = {}) {
  return pendingConfirmations({
    reports: epochReports(events),
    epoch: options.epoch ?? 7,
    blockTimestamps: new Map([[REPORT_BLOCK, REPORTED_AT]]),
    now: options.now ?? EARLY,
    auditor,
    auditors: options.auditors ?? [A, B],
    ...(options.payoutByAuditor ? { payoutByAuditor: options.payoutByAuditor } : {}),
    auditedModels: MODELS,
  })
}

test('the rotation gives each model a primary auditor and a confirmer, and swaps them every epoch', () => {
  // Auditors sort by address and models by name; in epoch e model i starts at auditor (i + e) mod A.
  assert.deepEqual(auditorRotationForModel('model-a', { auditors: [B, A], epoch: 7, availableModels: MODELS }), [B, A])
  assert.deepEqual(auditorRotationForModel('model-b', { auditors: [B, A], epoch: 7, availableModels: MODELS }), [A, B])
  assert.deepEqual(auditorRotationForModel('model-a', { auditors: [A, B], epoch: 8, availableModels: MODELS }), [A, B])
  assert.deepEqual(auditorRotationForModel('MODEL-B', { auditors: [A, B], epoch: 8, availableModels: MODELS }), [B, A])
  assert.deepEqual(auditorRotationForModel('model-a', { auditors: [A, B, C], epoch: 7, availableModels: MODELS }), [B, C, A])
  assert.deepEqual(auditorRotationForModel('unknown', { auditors: [A, B], epoch: 7, availableModels: MODELS }), [])
})

test('verifier assignment names each model\'s confirmer: the next auditor in its rotation', () => {
  assert.deepEqual([...confirmationAssignments({ auditors: [A, B], epoch: 7, availableModels: MODELS })], [[A, ['model-a']], [B, ['model-b']]])
  assert.deepEqual([...confirmationAssignments({ auditors: [A, B], epoch: 8, availableModels: MODELS })], [[A, ['model-b']], [B, ['model-a']]])
  assert.deepEqual([...confirmationAssignments({ auditors: [A, B, C], epoch: 7, availableModels: MODELS })], [[A, ['model-b']], [B, []], [C, ['model-a']]])
  assert.deepEqual([...confirmationAssignments({ auditors: [A], epoch: 7, availableModels: MODELS })], [[A, []]], 'nobody confirms alone')
})

test('with two auditors each one confirms the other\'s DIFFs, and the roles swap the next epoch', () => {
  // Epoch 7: B audits model-a and A audits model-b (see the rotation above).
  const epoch7 = [
    audited({ auditor: B, model: 'model-a', verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: A, model: 'model-b', verdict: VERIFIER_VERDICT.DIFF }),
  ]
  const forA = pendingFor(A, epoch7)
  const forB = pendingFor(B, epoch7)
  assert.deepEqual(forA.map((entry) => [entry.model, entry.confirmer, entry.mine]), [['model-a', A, true], ['model-b', B, false]])
  assert.deepEqual(forB.map((entry) => [entry.model, entry.confirmer, entry.mine]), [['model-a', A, false], ['model-b', B, true]])
  assert.deepEqual(forA[0]!.waiting, [{ verdict: 'DIFF', reports: 1, required: 2 }])
  assert.deepEqual(forA[0]!.reporters, [B])

  // Epoch 8: A audits model-a, so B confirms it.
  const epoch8 = [audited({ auditor: A, model: 'model-a', verdict: VERIFIER_VERDICT.DIFF })]
  assert.deepEqual(pendingFor(B, epoch8, { epoch: 8 }).map((entry) => [entry.model, entry.confirmer, entry.mine]), [['model-a', B, true]])
  assert.equal(pendingFor(A, epoch8, { epoch: 8 })[0]!.mine, false, 'an auditor never confirms its own report')
})

test('a confirmer\'s SAME ends it: the seller got its second opinion and nobody else is asked', () => {
  const auditors = [A, B, C]
  const disagreed = [
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: C, verdict: VERIFIER_VERDICT.SAME }),
  ]
  for (const now of [EARLY, LATE, LATE * 2]) {
    for (const auditor of auditors) {
      const [entry] = pendingFor(auditor, disagreed, { auditors, now })
      assert.equal(entry!.disputed, true)
      assert.equal(entry!.confirmer, null)
      assert.equal(entry!.mine, false)
    }
  }
})

test('a report from an auditor outside the rotation goes to the model\'s primary auditor first', () => {
  const events = [audited({ auditor: C, verdict: VERIFIER_VERDICT.DIFF })]
  assert.equal(pendingFor(B, events)[0]!.confirmer, B)
  assert.equal(pendingFor(B, events)[0]!.mine, true)
  assert.equal(pendingFor(A, events)[0]!.mine, false)
})

test('when the confirmer\'s time is up the next auditor is asked, and only that one', () => {
  const auditors = [A, B, C]
  const events = [audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF })]
  assert.equal(pendingFor(A, events, { auditors, now: LATE - 1 })[0]!.mine, false, 'C still has its turn')
  assert.equal(pendingFor(C, events, { auditors, now: LATE - 1 })[0]!.mine, true)
  assert.equal(pendingFor(A, events, { auditors, now: LATE })[0]!.mine, true, 'it is A\'s turn now')
  assert.equal(pendingFor(C, events, { auditors, now: LATE })[0]!.mine, false, 'C\'s turn is over')
  assert.equal(pendingFor(B, events, { auditors, now: LATE })[0]!.mine, false, 'still not its own report')
})

test('only verdicts with fewer reports than they need wait', () => {
  const events = [
    audited({ auditor: A, agentId: 1n, verdict: VERIFIER_VERDICT.SAME }),
    audited({ auditor: A, agentId: 2n, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: B, agentId: 2n, verdict: VERIFIER_VERDICT.DIFF }),
    // A SAME against a live DIFF needs as many auditors as the DIFF.
    audited({ auditor: A, agentId: 3n, verdict: VERIFIER_VERDICT.SAME, required: 2 }),
  ]
  const pending = pendingFor(C, events, { auditors: [A, B, C] })
  assert.deepEqual(pending.map((entry) => [entry.agentId, entry.waiting]), [[3n, [{ verdict: 'SAME', reports: 1, required: 2 }]]])
})

test('an auditor that changes its report moves its support', () => {
  const reports = epochReports([
    audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: A, verdict: VERIFIER_VERDICT.SAME }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF }),
  ])
  assert.deepEqual(verdictTallies([...reports.values()][0]!), [
    { verdict: 'DIFF', reports: 1, required: 2 },
    { verdict: 'SAME', reports: 1, required: 1 },
  ])
})

test('reports from before the service\'s verdict moved into or out of DIFF no longer count', () => {
  const events = [
    audited({ auditor: A, verdict: VERIFIER_VERDICT.SAME }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: C, verdict: VERIFIER_VERDICT.DIFF }),
    // The DIFF was recorded: the contract started round 1, where A's SAME does not count.
    audited({ auditor: C, verdict: VERIFIER_VERDICT.SAME, round: 1, required: 2 }),
  ]
  const report = [...epochReports(events).values()]
  assert.equal(report.length, 1)
  assert.equal(report[0]!.round, 1)
  assert.deepEqual(verdictTallies(report[0]!), [{ verdict: 'SAME', reports: 1, required: 2 }])
  const pending = pendingFor(B, events, { auditors: [A, B, C] })
  assert.deepEqual(pending.map((entry) => [entry.reporters, entry.confirmer, entry.mine]), [[[C], null, false]],
    'the contract stopped counting B\'s report, but B gave its opinion this epoch, so it is not asked again')
})

test('confirmation targets keep only this auditor\'s confirmations, under a configured service', () => {
  const pending = pendingFor(A, [
    audited({ auditor: B, agentId: 1n, model: 'model-a', service: 'served-a', verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: B, agentId: 2n, model: 'model-a', service: 'unknown', verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: A, agentId: 3n, model: 'model-b', verdict: VERIFIER_VERDICT.DIFF }),
  ])
  const targets = confirmationTargetsByModel(pending, (model) => (model === 'model-a' ? ['model-a', 'Served-A'] : [model]))
  assert.deepEqual([...targets.keys()], ['model-a'])
  assert.deepEqual([...targets.get('model-a')!.values()], [
    { agentId: 1n, service: 'Served-A', waiting: [{ verdict: 'DIFF', reports: 1, required: 2 }], ownReportedAt: null },
  ])
})

test('a confirmer\'s turn has an end only when another auditor is asked after it', () => {
  const events = [audited({ auditor: B, agentId: 1n, model: 'model-a', verdict: VERIFIER_VERDICT.DIFF })]
  const endsAt = (auditors: string[], now: number) => pendingFor(A, events, { auditors, now })[0]!.turnEndsAt
  assert.equal(endsAt([A, B, C], EARLY), REPORTED_AT + CONFIRMATION_WINDOW_SECONDS)
  assert.equal(endsAt([A, B, C], LATE), REPORTED_AT + 2 * CONFIRMATION_WINDOW_SECONDS)
  assert.equal(endsAt([A, B], LATE), null, 'nobody else can confirm it')
})

test('own result tallies show what this auditor submitted and what still waits', () => {
  const reports = epochReports([
    audited({ auditor: A, agentId: 1n, verdict: VERIFIER_VERDICT.SAME }),
    audited({ auditor: A, agentId: 2n, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: B, agentId: 3n, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: A, agentId: 3n, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: A, agentId: 4n, model: 'model-b', verdict: VERIFIER_VERDICT.DIFF }),
  ])
  assert.deepEqual(
    ownResultTallies({ reports, auditor: A, modelHash: modelHash('model-a') }).map((entry) => [entry.agentId, entry.tally]),
    [
      [1n, { verdict: 'SAME', reports: 1, required: 1 }],
      [2n, { verdict: 'DIFF', reports: 1, required: 2 }],
      [3n, { verdict: 'DIFF', reports: 2, required: 2 }],
    ],
  )
})

test('epoch reports are read from the epoch\'s first block, never before the deployment', async () => {
  const calls: unknown[] = []
  const reports = await loadEpochReports({
    reader: {
      async firstBlockAtOrAfter(timestamp, floor) {
        calls.push(['first', timestamp, floor])
        return 42
      },
      async queryServiceAudits(fromBlock, toBlock) {
        calls.push(['query', fromBlock, toBlock])
        return [audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF })]
      },
    },
    epochStartedAt: STARTED,
    deploymentBlock: 7,
  })
  assert.deepEqual(calls, [['first', STARTED, 7], ['query', 42, 'latest']])
  assert.equal(reports.size, 1)
})

test('a waiting report is dropped once the contract no longer counts it or its verdict is already recorded', async () => {
  const events = [
    audited({ auditor: B, agentId: 1n, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: B, agentId: 2n, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: B, agentId: 3n, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: B, agentId: 4n, verdict: VERIFIER_VERDICT.DIFF }),
  ]
  const pending = pendingFor(A, events)
  assert.deepEqual(pending.map((entry) => [entry.agentId, entry.mine]), [[1n, true], [2n, true], [3n, true], [4n, true]])
  const kept = await dropSettledConfirmations(pending, {
    // Agent 2: a DIFF was recorded or an auditor revoked since, so the round moved on.
    reportRound: async (agentId) => (agentId === 2n ? 1 : 0),
    serviceStatusByHash: async (agentId) => ({
      // Agent 3: DIFF already recorded this epoch (a resent report after its confirmation).
      // Agent 4: DIFF recorded last epoch; this epoch's DIFF still needs confirming to stay live.
      verdict: agentId === 3n || agentId === 4n ? VERIFIER_VERDICT.DIFF : VERIFIER_VERDICT.SAME,
      epoch: agentId === 3n ? 7n : 6n,
    }),
  }, 7n)
  assert.deepEqual(kept.map((entry) => entry.agentId), [1n, 4n])
})

test('this auditor\'s latest report block per service, across report rounds', () => {
  const events = [
    { ...audited({ auditor: A, verdict: VERIFIER_VERDICT.SAME, round: 0 }), blockNumber: 10 },
    { ...audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF, round: 0 }), blockNumber: 12 },
    { ...audited({ auditor: A, verdict: VERIFIER_VERDICT.SAME, round: 1 }), blockNumber: 20 },
    { ...audited({ auditor: A, agentId: 2n, verdict: VERIFIER_VERDICT.SAME }), blockNumber: 15 },
    { ...audited({ auditor: B, agentId: 3n, verdict: VERIFIER_VERDICT.SAME }), blockNumber: 16 },
  ]
  const reports = ownLatestReports(events, A.toLowerCase())
  assert.equal(reports.get(reportKey(1n, serviceHash('model-a'), modelHash('model-a')))?.blockNumber, 20)
  assert.equal(reports.get(reportKey(1n, serviceHash('model-a'), modelHash('model-a')))?.round, 1)
  assert.equal(reports.get(reportKey(2n, serviceHash('model-a'), modelHash('model-a')))?.blockNumber, 15)
  assert.equal(reports.has(reportKey(3n, serviceHash('model-a'), modelHash('model-a'))), false)
})

test('a finished local result answers a confirmation only for the reported service and when not yet submitted', () => {
  const target = { agentId: 1n, service: 'Served-A', waiting: [{ verdict: 'SAME' as const, reports: 1, required: 2 }] }
  // Never reported on it: a finished result for the service is submitted next and counts.
  assert.equal(localResultAnswersConfirmation({ ...target, ownReportedAt: null }, { service: 'served-a', completedAt: 500 }), true)
  // A result for another alias adds nothing to this service's tally.
  assert.equal(localResultAnswersConfirmation({ ...target, ownReportedAt: null }, { service: 'served-b', completedAt: 500 }), false)
  assert.equal(localResultAnswersConfirmation({ ...target, ownReportedAt: null }, null), false)
  // Reported in a round the contract no longer counts: the old result was that report; audit again.
  assert.equal(localResultAnswersConfirmation({ ...target, ownReportedAt: 600 }, { service: 'Served-A', completedAt: 500 }), false)
  // A result newer than that report (the re-audit) is submitted next.
  assert.equal(localResultAnswersConfirmation({ ...target, ownReportedAt: 600 }, { service: 'Served-A', completedAt: 700 }), true)
})

test('a local result answers a waiting DIFF only when it was made at least an hour after the first report', () => {
  const target = { agentId: 1n, service: 'served-a', waiting: [], ownReportedAt: null, firstChecks: ['kbf' as const], firstReportedAt: 10_000 }
  // Its earliest request before the other auditor reported, or within the hour after: not fresh material, audited again.
  const at = (firstRequestAt: number | null | undefined, completedAt = 20_000) => ({ service: 'served-a', completedAt, firstRequestAt })
  assert.equal(localResultAnswersConfirmation(target, at(9_000)), false)
  assert.equal(localResultAnswersConfirmation(target, at(10_000 + 3_599)), false)
  assert.equal(localResultAnswersConfirmation(target, at(10_000 + 3_600)), true)
  // Finished well after the cutoff, but its first request (or a reused batch) was before it: the time is the earliest request's.
  assert.equal(localResultAnswersConfirmation(target, at(10_000 + 600, 10_000 + 9_000)), false)
  // A summary with no request time (written before the field, or with no timed request) is never fresh.
  assert.equal(localResultAnswersConfirmation(target, at(null)), false)
  assert.equal(localResultAnswersConfirmation(target, at(undefined)), false)
  // A confirmation that used up its attempts undecided is never sent: it answers whatever its time, so it is not re-planned.
  assert.equal(localResultAnswersConfirmation(target, { ...at(null), decided: 'undecided-confirmation' }), true)
})

// Liveness edge cases: what happens to a DIFF when the auditor who should confirm it does not.

test('an auditor never confirms its own DIFF, however late in the epoch', () => {
  const events = [audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF })]
  for (const now of [EARLY, LATE, LATE * 2]) {
    const [entry] = pendingFor(A, events, { auditors: [A, B, C], now })
    assert.equal(entry!.mine, false, `at ${now}`)
    assert.deepEqual(entry!.waiting, [{ verdict: 'DIFF', reports: 1, required: 2 }])
  }
  // Reporting it again adds nothing: the contract counts distinct auditors.
  const twice = [...events, audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF })]
  assert.deepEqual(pendingFor(B, twice, { auditors: [A, B, C] })[0]!.waiting, [{ verdict: 'DIFF', reports: 1, required: 2 }])
})

test('an absent confirmer blocks nothing: one auditor at a time, every 12 hours, starting over after the last', () => {
  const auditors = [A, B, C, D]
  const rotation = auditorRotationForModel('model-a', { auditors, epoch: 7, availableModels: MODELS })
  const [reporter, confirmer, third, fourth] = rotation as [string, string, string, string]
  const events = [audited({ auditor: reporter, verdict: VERIFIER_VERDICT.DIFF })]
  const onTurn = (now: number) => [reporter, confirmer, third, fourth].filter((auditor) => pendingFor(auditor, events, { auditors, now })[0]!.mine)
  assert.equal(CONFIRMATION_WINDOW_SECONDS, 12 * 60 * 60)
  assert.deepEqual(onTurn(EARLY), [confirmer])
  assert.deepEqual(onTurn(LATE - 1), [confirmer], 'one second before its time is up')
  assert.deepEqual(onTurn(LATE), [third])
  assert.deepEqual(onTurn(REPORTED_AT + 2 * CONFIRMATION_WINDOW_SECONDS), [fourth])
  assert.deepEqual(onTurn(REPORTED_AT + 3 * CONFIRMATION_WINDOW_SECONDS), [confirmer])
})

test('a revoked auditor is never asked to confirm: the next auditor has the turn at once', () => {
  const auditors = [A, B, C, D]
  const [reporter, confirmer, third, fourth] = auditorRotationForModel('model-a', { auditors, epoch: 7, availableModels: MODELS }) as [string, string, string, string]
  const events = [audited({ auditor: reporter, verdict: VERIFIER_VERDICT.DIFF })]
  const entry = (auditor: string, revoked: string[], now = EARLY) => pendingConfirmations({
    reports: epochReports(events),
    epoch: 7,
    blockTimestamps: new Map([[REPORT_BLOCK, REPORTED_AT]]),
    revoked: new Set(revoked),
    now,
    auditor,
    auditors,
    auditedModels: MODELS,
  })[0]!
  assert.equal(entry(third, [confirmer]).confirmer, third)
  assert.equal(entry(third, [confirmer]).mine, true)
  assert.equal(entry(confirmer, [confirmer]).mine, false)
  assert.equal(entry(fourth, [confirmer], LATE).confirmer, fourth, 'the turns skip it from then on')
  assert.equal(entry(third, [confirmer, third, fourth]).confirmer, null, 'nobody is left')
})

test('a turn counts from the first waiting report, in chain time', () => {
  const auditors = [A, B, C]
  const events = [audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF, block: 9 })]
  const reports = epochReports(events)
  assert.deepEqual(waitingReportBlocks(reports), [9])
  const pending = (now: number, blockTimestamps: ReadonlyMap<number, number>) => pendingConfirmations({
    reports, epoch: 7, blockTimestamps, now, auditor: A, auditors, auditedModels: MODELS,
  })[0]!
  const reportedLater = new Map([[9, LATE]])
  assert.equal(pending(LATE, reportedLater).mine, false, 'the report is new, so its first confirmer has its turn')
  assert.equal(pending(LATE + CONFIRMATION_WINDOW_SECONDS, reportedLater).mine, true)
})

test('a seller gets no third opinion when the verdict flips: reports from earlier rounds still count as opinions', () => {
  const auditors = [A, B, C, D, E]
  const events = [
    audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF, round: 0 }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF, round: 0 }),
    // A late audit outside the planner, e.g. an absent auditor coming back, moved the round on.
    audited({ auditor: C, verdict: VERIFIER_VERDICT.SAME, round: 1 }),
    audited({ auditor: D, verdict: VERIFIER_VERDICT.DIFF, round: 2 }),
  ]
  for (const auditor of auditors) {
    const [entry] = pendingFor(auditor, events, { auditors, now: LATE })
    assert.deepEqual(entry!.waiting, [{ verdict: 'DIFF', reports: 1, required: 2 }])
    assert.equal(entry!.disputed, true)
    assert.equal(entry!.mine, false)
  }
  // Its block is still read: an opinion of a revoked auditor does not count, so a report may not be disputed after all.
  assert.deepEqual(waitingReportBlocks(epochReports(events)), [REPORT_BLOCK])
})

test('after a mid-epoch revocation the waiting DIFF gets exactly one more confirmer, whose result is sent', async () => {
  const { otherOpinions, thirdOpinionReason, opinionKey } = await import('./third-opinion.js')
  const auditors = [A, B, C, D, E]
  const [revokedAuditor, first, second, third] = auditorRotationForModel('model-a', { auditors, epoch: 7, availableModels: MODELS }) as [string, string, string, string]
  // The revoked auditor's DIFF stopped counting (the revocation moved the round on); the next auditor's DIFF waits.
  const events = [
    audited({ auditor: revokedAuditor, verdict: VERIFIER_VERDICT.DIFF, round: 0 }),
    audited({ auditor: first, verdict: VERIFIER_VERDICT.DIFF, round: 1 }),
  ]
  const revoked = new Set([revokedAuditor])
  const entry = (auditor: string, now = EARLY) => pendingConfirmations({
    reports: epochReports(events), epoch: 7, blockTimestamps: new Map([[REPORT_BLOCK, REPORTED_AT]]),
    revoked, now, auditor, auditors, auditedModels: MODELS,
  })[0]!
  assert.equal(entry(second).confirmer, second)
  assert.equal(entry(second).mine, true)
  assert.equal(entry(third, LATE).confirmer, third, 'an absent confirmer is still replaced after 12 hours')

  const key = opinionKey(1n, serviceHash('model-a'), modelHash('model-a'))
  assert.equal(thirdOpinionReason(otherOpinions(events, second, revoked).get(key), { confirmsDiff: true }, true), null, 'its confirmation is sent')
  assert.match(
    thirdOpinionReason(otherOpinions(events, second).get(key), { confirmsDiff: true }, true) ?? '',
    /never a third/, 'counting the revoked auditor, it would be dropped as a third opinion',
  )

  // Once confirmed (2 of 2 in the new round), nothing waits and nobody else is asked.
  events.push(audited({ auditor: second, verdict: VERIFIER_VERDICT.DIFF, round: 1, required: 2 }))
  const after = pendingConfirmations({
    reports: epochReports(events), epoch: 7, blockTimestamps: new Map([[REPORT_BLOCK, REPORTED_AT]]),
    revoked, now: LATE, auditor: third, auditors, auditedModels: MODELS,
  })
  assert.equal(after.length, 0)
})

test('two agreeing opinions of approved auditors leave nobody to ask, also while a DIFF still waits in a later round', () => {
  const auditors = [A, B, C, D]
  const events = [
    audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF, round: 0 }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF, round: 1 }),
  ]
  for (const auditor of auditors) {
    const [entry] = pendingFor(auditor, events, { auditors, now: LATE })
    assert.equal(entry!.confirmer, null)
    assert.equal(entry!.mine, false)
  }
})

test('an UNDETERMINED confirmer gave no opinion: the next auditor is asked at once', () => {
  const auditors = [A, B, C]
  const [reporter, confirmer, third] = auditorRotationForModel('model-a', { auditors, epoch: 7, availableModels: MODELS }) as [string, string, string]
  const events = [
    audited({ auditor: reporter, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: confirmer, verdict: VERIFIER_VERDICT.UNDETERMINED }),
  ]
  const [entry] = pendingFor(third, events, { auditors })
  assert.equal(entry!.disputed, false)
  assert.equal(entry!.confirmer, third)
  assert.equal(entry!.mine, true)
})

test('disputed sellers are the ones two auditors disagree on this epoch, per model', () => {
  const reports = epochReports([
    audited({ auditor: A, agentId: 1n, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: B, agentId: 1n, verdict: VERIFIER_VERDICT.SAME }),
    audited({ auditor: A, agentId: 2n, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: B, agentId: 2n, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: A, agentId: 3n, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: B, agentId: 3n, verdict: VERIFIER_VERDICT.UNDETERMINED }),
  ])
  assert.deepEqual([...disputedSellers(reports)], [disputeKey(1n, modelHash('model-a'))])
})

test('block timestamps come from the chain, and a missing block is an error rather than a guess', async () => {
  const headers = new Map([[1, { timestamp: 100 }], [2, { timestamp: 200 }]])
  const reader = { getBlock: async (block: number) => headers.get(block) ?? null }
  assert.deepEqual(await loadBlockTimestamps(reader, [1, 2]), new Map([[1, 100], [2, 200]]))
  await assert.rejects(loadBlockTimestamps(reader, [3]), /block 3 of an earlier report is unavailable/)
})

test('once every auditor has reported and they disagree, nobody is asked again this epoch', () => {
  const events = [
    audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.SAME }),
  ]
  for (const auditor of [A, B]) {
    const [entry] = pendingFor(auditor, events, { now: LATE })
    assert.equal(entry!.confirmer, null)
    assert.equal(entry!.mine, false)
    assert.deepEqual(entry!.reporters.sort(), [A, B].sort())
  }
})

test('with two auditors the turns change nothing: the other auditor stays the confirmer', () => {
  const events = [audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF })]
  assert.deepEqual([EARLY, LATE].map((now) => pendingFor(B, events, { now })[0]!.mine), [true, true])
  assert.deepEqual([EARLY, LATE].map((now) => pendingFor(A, events, { now })[0]!.mine), [false, false])
})

test('a second DIFF from the fallback auditor leaves nothing waiting, also for the confirmer that comes back late', () => {
  const auditors = [A, B, C]
  const [reporter, confirmer, third] = auditorRotationForModel('model-a', { auditors, epoch: 7, availableModels: MODELS }) as [string, string, string]
  const events = [
    audited({ auditor: reporter, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: third, verdict: VERIFIER_VERDICT.DIFF }),
  ]
  assert.deepEqual(pendingFor(confirmer, events, { auditors, now: LATE }), [])
})

test('every auditor works out the same confirmer, whatever order or case the auditors are listed in', () => {
  const auditors = [A, B, C]
  const events = [audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF })]
  const expected = pendingFor(A, events, { auditors })[0]!.confirmer
  for (const listed of [[C, B, A], [B.toLowerCase(), A.toLowerCase(), C.toLowerCase()], [A, A, B, C]]) {
    for (const auditor of auditors) {
      assert.equal(pendingFor(auditor, events, { auditors: listed })[0]!.confirmer, expected)
    }
  }
})

test('a local result answers a waiting DIFF only when it decided a check that flagged it', () => {
  const target = { agentId: 1n, service: 'served-a', waiting: [], ownReportedAt: null, firstChecks: ['output-cap' as const], firstReportedAt: 10_000 }
  const later = 10_000 + 7_200
  // A first look whose questions said SAME and whose cap check did not decide: the cap must still be asked.
  assert.equal(localResultAnswersConfirmation(target, { service: 'served-a', completedAt: later, firstRequestAt: later, decided: ['kbf'] }), false)
  assert.equal(localResultAnswersConfirmation(target, { service: 'served-a', completedAt: later, firstRequestAt: later, decided: ['kbf', 'output-cap'] }), true)
  // A confirmation that ran and did not decide is retried by the epoch plan within its attempts, not here.
  assert.equal(localResultAnswersConfirmation(target, { service: 'served-a', completedAt: later, firstRequestAt: later, decided: 'undecided-confirmation' }), true)
})

test('a questions confirmation that ended UNDETERMINED after its attempts answers the target and is not planned again', () => {
  const target = { agentId: 1n, service: 'served-a', waiting: [], ownReportedAt: null, firstChecks: ['kbf' as const], firstReportedAt: 10_000 }
  const undetermined = { status: 'UNDETERMINED', parsedProbeCount: 40, tokenizerPrecheck: { outcome: 'match' }, outcomeReason: { code: 'deadline_exceeded' }, confirmsDiff: true }
  const later = { service: 'served-a', completedAt: 10_000 + 7_200, firstRequestAt: 10_000 + 7_200 }
  // Still within its attempts: the epoch plan audits it again, so it does not answer yet.
  assert.equal(localResultAnswersConfirmation(target, { ...later, decided: localConfirmationDecision(undetermined, false) }), false)
  // Its attempts are used up (the cell is done): it answers, and the seller is not audited in every run.
  assert.equal(localResultAnswersConfirmation(target, { ...later, decided: localConfirmationDecision(undetermined, true) }), true)
  // A first look that ended UNDETERMINED (a run that overlapped the other auditor's flag) answers nothing.
  const { confirmsDiff: _confirmsDiff, ...firstLook } = undetermined
  assert.equal(localResultAnswersConfirmation(target, { ...later, decided: localConfirmationDecision(firstLook, true) }), false)
})

test('a local confirmation of two flags answers when one flags again or both decided, not when one is left open', () => {
  const target = { agentId: 1n, service: 'served-a', waiting: [], ownReportedAt: null, firstChecks: ['output-cap' as const, 'kbf' as const], firstReportedAt: 10_000 }
  const later = { service: 'served-a', completedAt: 20_000, firstRequestAt: 20_000 }
  assert.equal(localResultAnswersConfirmation(target, { ...later, decided: ['kbf'], flagged: [] }), false, 'the cap check is left open: retried')
  assert.equal(localResultAnswersConfirmation(target, { ...later, decided: ['output-cap', 'kbf'], flagged: ['output-cap'] }), true)
  assert.equal(localResultAnswersConfirmation(target, { ...later, decided: ['kbf'], flagged: ['kbf'] }), true, 'the questions flagged again')
  assert.equal(localResultAnswersConfirmation(target, { ...later, decided: ['output-cap', 'kbf'], flagged: [] }), true, 'both passed')
})

test('a dry run\'s verifier.testTiming shortens a confirmer\'s turn and the fresh-material delay; without it the rules\' stand', () => {
  const auditors = [A, B, C, D]
  const rotation = auditorRotationForModel('model-a', { auditors, epoch: 7, availableModels: MODELS })
  const [reporter, confirmer, third] = rotation as [string, string, string, string]
  const events = [audited({ auditor: reporter, verdict: VERIFIER_VERDICT.DIFF })]
  const onTurn = (now: number, timing?: { confirmationWindowSeconds: number }) => rotation.filter((auditor) => pendingConfirmations({
    reports: epochReports(events), epoch: 7, blockTimestamps: new Map([[REPORT_BLOCK, REPORTED_AT]]),
    now, auditor, auditors, auditedModels: MODELS, timing,
  })[0]!.mine)
  // Five minutes after the report: still the first confirmer's turn by the rules, the next one's with a 5-minute turn.
  assert.deepEqual(onTurn(REPORTED_AT + 300), [confirmer])
  assert.deepEqual(onTurn(REPORTED_AT + 299, { confirmationWindowSeconds: 300 }), [confirmer])
  assert.deepEqual(onTurn(REPORTED_AT + 300, { confirmationWindowSeconds: 300 }), [third])
  assert.deepEqual(onTurn(REPORTED_AT + 300, undefined), [confirmer])

  const target = { agentId: 1n, service: 'served-a', waiting: [], ownReportedAt: null, firstChecks: ['kbf' as const], firstReportedAt: 10_000 }
  const local = { service: 'served-a', completedAt: 20_000, firstRequestAt: 10_000 + 120 }
  assert.equal(localResultAnswersConfirmation(target, local), false, 'two minutes after the report is not fresh by the rules')
  assert.equal(localResultAnswersConfirmation(target, local, { confirmationMinDelaySeconds: 120 }), true)
  assert.equal(localResultAnswersConfirmation(target, local, { confirmationWindowSeconds: 120 }), false, 'only the delay it sets is shortened')
})

const KBF_QUESTIONS = 1 << 0
const KBF_RANDOMNESS = 1 << 1

test('V2 KBF disjoint DIFF check masks keep scheduling a confirmer until a bit reaches quorum', () => {
  const auditors = [A, B, C]
  // A flags QUESTIONS (bit 0) and B flags RANDOMNESS (bit 1): neither bit has 2/2 on-chain, so C is asked next.
  const disjoint = [
    audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_RANDOMNESS }),
  ]
  const [entry] = pendingFor(C, disjoint, { auditors })
  assert.ok(entry, 'disjoint DIFF masks still wait for quorum')
  assert.deepEqual(entry.waiting, [{ verdict: 'DIFF', reports: 1, required: 2 }])
  assert.equal(entry.waitingChecks, KBF_QUESTIONS | KBF_RANDOMNESS)
  assert.equal(entry.disputed, false)
  assert.equal(entry.confirmer, C)
  assert.equal(entry.mine, true)
  // Once two auditors flag the same check bit, quorum is reached and nothing waits.
  const matched = [
    audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS }),
  ]
  assert.deepEqual(pendingFor(C, matched, { auditors }), [])
  // Reports without check masks still stop at two DIFFs without scheduling C.
  const legacy = [
    audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF }),
  ]
  assert.deepEqual(pendingFor(C, legacy, { auditors }), [])
})

test('an auditor that changes the checks of its DIFF moves their support, and a later SAME withdraws them', () => {
  const auditors = [A, B, C]
  const disjoint = [
    audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_RANDOMNESS }),
  ]
  const replaced = [...disjoint, audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS })]
  assert.deepEqual(pendingFor(C, replaced, { auditors }), [], 'both name the questions now')
  const withdrawn = [...disjoint, audited({ auditor: B, verdict: VERIFIER_VERDICT.SAME, checks: 0 })]
  assert.equal(pendingFor(C, withdrawn, { auditors })[0]!.waitingChecks, KBF_QUESTIONS)
})

test('a check nobody names any more starts its wait again when it is next reported', () => {
  const events = [
    audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS, block: 1 }),
    audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_RANDOMNESS, block: 2 }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_RANDOMNESS, block: 3 }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS, block: 4 }),
  ]
  const [report] = epochReports(events).values()
  // By check bit: randomness (1) since A's change, the questions (0) only since B named them again.
  assert.deepEqual([...report!.firstCheckBlock!], [[1, 2], [0, 4]])
})

test('a waiting check the recorded DIFF does not have is still confirmed, and is settled once it does', async () => {
  // Round 0 recorded the questions from two auditors and moved the round; in round 1 C flags randomness.
  const events = [
    audited({ auditor: A, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS }),
    audited({ auditor: B, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS }),
    audited({ auditor: C, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_RANDOMNESS, round: 1 }),
  ]
  const pending = pendingFor(D, events, { auditors: [A, B, C, D] })
  assert.deepEqual(pending.map((entry) => [entry.mine, entry.waitingChecks]), [[true, KBF_RANDOMNESS]])
  const kept = (flags: number | undefined, model = 'model-a') => dropSettledConfirmations(pending, {
    reportRound: async () => 1,
    serviceStatusByHash: async () => ({ verdict: VERIFIER_VERDICT.DIFF, epoch: 7n, flags, modelHash: modelHash(model) }),
  }, 7n)
  assert.equal((await kept(KBF_QUESTIONS)).length, 1, 'randomness can still merge into the recorded DIFF')
  assert.equal((await kept(KBF_QUESTIONS | KBF_RANDOMNESS)).length, 0, 'randomness is recorded too')
  assert.equal((await kept(KBF_QUESTIONS | KBF_RANDOMNESS, 'model-b')).length, 1, 'another model\'s DIFF settles nothing here')
  assert.equal((await kept(undefined)).length, 1, 'recorded checks that are not known settle no check')
})

const PAYOUT = getAddress('0x00000000000000000000000000000000000000f6')
/** A and B are one operator's hot keys with one payout address; C has its own. */
const SHARED = new Map([[A, PAYOUT], [B, PAYOUT], [C, C]])

test('two keys that share a payout are one voter: their DIFFs on the same check stay 1 of 2', () => {
  const events = [
    audited({ auditor: A, reporter: PAYOUT, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS }),
    audited({ auditor: B, reporter: PAYOUT, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS }),
  ]
  const report = [...epochReports(events).values()][0]!
  assert.deepEqual([...report.byAuditor], [[PAYOUT, VERIFIER_VERDICT.DIFF]])
  assert.deepEqual(verdictTallies(report), [{ verdict: 'DIFF', reports: 1, required: 2 }])
  const [waiting] = pendingFor(C, events, { auditors: [A, B, C], payoutByAuditor: SHARED })
  assert.deepEqual([waiting!.reporters, waiting!.confirmer, waiting!.mine], [[PAYOUT], C, true])
  // The other operator's DIFF on the same check is the second vote.
  const confirmed = [...events, audited({ auditor: C, reporter: C, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS })]
  assert.deepEqual(verdictTallies([...epochReports(confirmed).values()][0]!), [{ verdict: 'DIFF', reports: 2, required: 2 }])
  // The same two events without payouts, as reports were counted before, are two voters.
  const separate = events.map(({ reporter: _reporter, ...event }) => event)
  assert.deepEqual(verdictTallies([...epochReports(separate).values()][0]!), [{ verdict: 'DIFF', reports: 2, required: 2 }])
})

test('a sibling key\'s later report replaces the operator\'s verdict, it does not dispute it', () => {
  const events = [
    audited({ auditor: A, reporter: PAYOUT, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS }),
    audited({ auditor: B, reporter: PAYOUT, verdict: VERIFIER_VERDICT.SAME, checks: 0 }),
  ]
  const reports = epochReports(events)
  assert.deepEqual([...[...reports.values()][0]!.byAuditor], [[PAYOUT, VERIFIER_VERDICT.SAME]])
  assert.equal(disputedSellers(reports).size, 0, 'one operator cannot disagree with itself')
  assert.deepEqual(pendingFor(C, events, { auditors: [A, B, C], payoutByAuditor: SHARED }), [])
})

test('an operator\'s other key is never asked to confirm its DIFF, however late', () => {
  for (const reporter of [A, B]) {
    const events = [audited({ auditor: reporter, reporter: PAYOUT, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS })]
    for (const now of [EARLY, LATE, LATE + CONFIRMATION_WINDOW_SECONDS]) {
      const turn = (auditor: string) => pendingFor(auditor, events, { auditors: [A, B, C], payoutByAuditor: SHARED, now })[0]!
      assert.deepEqual([A, B, C].map((auditor) => turn(auditor).mine), [false, false, true])
      // With the operator's two keys alone there is nobody to confirm it.
      assert.equal(pendingFor(A, events, { payoutByAuditor: SHARED, now })[0]!.confirmer, null)
    }
  }
})

test('own results are looked up by payout, so either key finds what the other one sent', () => {
  const events = [audited({ auditor: A, reporter: PAYOUT, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS, block: 9 })]
  assert.deepEqual([...ownLatestReports(events, PAYOUT).values()].map((own) => [own.verdict, own.blockNumber, own.flags]), [[VERIFIER_VERDICT.DIFF, 9, KBF_QUESTIONS]])
  assert.equal(ownLatestReports(events, B).size, 0, 'the key itself reported nothing')
  assert.deepEqual(
    ownResultTallies({ reports: epochReports(events), auditor: PAYOUT, modelHash: modelHash('model-a') }).map(({ tally }) => tally),
    [{ verdict: 'DIFF', reports: 1, required: 2 }],
  )
})

test('a revoked key\'s opinion does not count under its payout address either', () => {
  const auditors = [A, B, C, D, E]
  const [removed, first, second] = auditorRotationForModel('model-a', { auditors, epoch: 7, availableModels: MODELS }) as [string, string, string]
  const cold = getAddress('0x00000000000000000000000000000000000000f1')
  const payoutByAuditor = new Map([[removed, cold]])
  const opinion = { auditor: removed, reporter: cold, verdict: VERIFIER_VERDICT.SAME, round: 0 }
  const waiting = audited({ auditor: first, verdict: VERIFIER_VERDICT.DIFF, round: 1 })
  const entry = (events: ReportEvent[], revoked: string[]) => pendingConfirmations({
    reports: epochReports(events), epoch: 7, blockTimestamps: new Map([[REPORT_BLOCK, REPORTED_AT]]),
    revoked: new Set(revoked), now: EARLY, auditor: second, auditors, payoutByAuditor, auditedModels: MODELS,
  })[0]!
  const before = entry([audited(opinion), waiting], [])
  assert.deepEqual([before.disputed, before.confirmer], [true, null], 'while it may act, the two disagree')
  const after = entry([audited(opinion), waiting], [removed])
  assert.deepEqual([after.disputed, after.confirmer, after.mine], [false, second, true])
  // An opinion another key of the operator gave too still counts.
  const sibling = entry([audited(opinion), audited({ ...opinion, auditor: E }), waiting], [removed])
  assert.deepEqual([sibling.disputed, sibling.confirmer], [true, null])
})

test('an operator with two keys gets one confirmation turn per cycle, rotating to its sibling if the first misses', () => {
  const auditors = [A, B, C, D]
  const [reporter, hot, sibling, independent] = auditorRotationForModel('model-a', { auditors, epoch: 7, availableModels: MODELS }) as [string, string, string, string]
  const payoutByAuditor = new Map([[hot, PAYOUT], [sibling, PAYOUT]])
  const events = [audited({ auditor: reporter, reporter, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS })]
  const confirmerAt = (now: number, payouts?: Map<string, string>) => pendingFor(independent, events, { auditors, now, ...(payouts ? { payoutByAuditor: payouts } : {}) })[0]!.confirmer
  assert.equal(confirmerAt(EARLY, payoutByAuditor), hot)
  assert.equal(confirmerAt(LATE, payoutByAuditor), independent, 'never the same operator twice in a row')
  assert.equal(confirmerAt(LATE + CONFIRMATION_WINDOW_SECONDS, payoutByAuditor), sibling, 'next cycle rotates to the operator\'s active sibling key')
  assert.equal(confirmerAt(LATE + 2 * CONFIRMATION_WINDOW_SECONDS, payoutByAuditor), independent)
  assert.equal(confirmerAt(LATE + 3 * CONFIRMATION_WINDOW_SECONDS, payoutByAuditor), hot, 'after every sibling key had a turn, cycles wrap around')
  // Keys without a shared payout are operators of their own.
  assert.equal(confirmerAt(LATE), sibling)
  // When the shared-payout operator is the only eligible confirmer, its sibling key takes over on the next window.
  const soleEvents = [audited({ auditor: C, reporter: C, verdict: VERIFIER_VERDICT.DIFF, checks: KBF_QUESTIONS })]
  const [firstKey, secondKey] = auditorRotationForModel('model-a', { auditors: [A, B, C], epoch: 7, availableModels: MODELS })
    .filter((key) => key !== C) as [string, string]
  const turn0 = pendingFor(firstKey, soleEvents, { auditors: [A, B, C], payoutByAuditor: SHARED, now: EARLY })[0]!
  const turn1 = pendingFor(secondKey, soleEvents, { auditors: [A, B, C], payoutByAuditor: SHARED, now: LATE })[0]!
  assert.deepEqual([turn0.confirmer, turn0.mine], [firstKey, true])
  assert.deepEqual([turn1.confirmer, turn1.mine], [secondKey, true])
})

test('a seller both contracts wait for is confirmed once for both; on two services the second follows the first', () => {
  const target = (service: string, checks: AuditCheckId[], firstReportedAt: number, ownReportedAt: number | null = null): ConfirmationTarget => ({
    agentId: 5n, service, waiting: [{ verdict: 'DIFF', reports: 1, required: 2 }], ownReportedAt, firstChecks: checks, firstReportedAt,
  })
  const of = (entry: ConfirmationTarget) => new Map([['model-a', new Map([['5', entry]])]])
  const merged = (kbf: ConfirmationTarget, billing: ConfirmationTarget) => mergeConfirmationTargets([of(kbf), of(billing)]).get('model-a')!.get('5')!

  const both = merged(target('model-a', ['kbf'], 1_000), target('Model-A', ['tokens', 'billing'], 2_000, 1_500))
  assert.deepEqual([...both.firstChecks!].sort(), ['billing', 'kbf', 'tokens'], 'every check either report names is repeated')
  assert.deepEqual([both.firstReportedAt, both.ownReportedAt, both.waiting.length, both.next], [2_000, 1_500, 2, undefined], 'fresh for the later report')

  const [model, billing] = [target('model-a', ['kbf'], 1_000), target('model-a-fast', ['tokens'], 2_000)]
  assert.deepEqual(merged(model, billing), { ...model, next: billing })
  // The second goes first when only its service can be audited now, and the first waits behind it.
  const pair = merged(model, billing)
  const with_ = (...services: string[]) => auditableConfirmation(pair, (service) => services.includes(service))
  assert.deepEqual(with_('model-a-fast'), { ...billing, next: model })
  assert.deepEqual([with_('model-a', 'model-a-fast'), with_('model-a'), with_()], [pair, pair, pair])
  assert.deepEqual(auditableConfirmation(model, () => false), model)

  // A seller only one contract waits for stays as it is.
  assert.deepEqual(mergeConfirmationTargets([new Map(), of(billing)]).get('model-a')!.get('5'), billing)
})

test('a finished first look answers a waiting SAME, so its seller is not paid for again before it is submitted', () => {
  const target = { service: 'Model-A', ownReportedAt: null }
  const done = { action: 'done', result: { service: 'model-a' } }
  assert.equal(firstLookAnswersConfirmation(target, done, undefined), true)
  assert.equal(firstLookAnswersConfirmation(target, { action: 'done', result: null }, undefined), true, 'its attempts are used up')
  assert.equal(firstLookAnswersConfirmation(target, undefined, undefined), false, 'not audited yet')
  assert.equal(firstLookAnswersConfirmation(target, { ...done, action: 'retry' }, undefined), false)
  assert.equal(firstLookAnswersConfirmation(target, { ...done, result: { service: 'model-b' } }, undefined), false, 'another service')
  assert.equal(firstLookAnswersConfirmation({ ...target, ownReportedAt: 100 }, done, 90), false, 'already reported, in an earlier round')
  assert.equal(firstLookAnswersConfirmation({ ...target, ownReportedAt: 100 }, done, 110), true)
})

test('the first confirmation to end counts every service this CLI audits, and the epoch ends them all', () => {
  const servicesFor = (model: string) => (model === 'model-a' ? ['model-a', 'model-a-fast'] : [])
  const waiting = (service: string, turnEndsAt: number | null, mine = true) => ({ mine, model: service.slice(0, 7), serviceHash: serviceHash(service), turnEndsAt })
  const first = (...entries: ReturnType<typeof waiting>[]) => firstConfirmationEnd(entries, servicesFor, 10_000)
  assert.equal(first(), null)
  assert.equal(first(waiting('model-a', 9_000), waiting('model-a-fast', 3_000)), 3_000, 'also a second service of the same seller')
  assert.equal(first(waiting('model-a-other', 2_000), waiting('model-b', 2_000), waiting('model-a', 2_000, false)), null, 'not ours to confirm')
  assert.deepEqual([first(waiting('model-a', null)), first(waiting('model-a', 20_000))], [10_000, 10_000])
})
