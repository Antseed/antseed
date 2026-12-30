import { AUDIT_TEST_COUNTS } from './audit-test-counts.js'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { AuditCheckId } from './audit-checks.js'
import type { ModelAuditSummaryV1, VerifierRunManifestV1 } from './audit-artifacts.js'
import { settleAuditVerdict } from './close-call.js'
import {
  AUDITOR_FAILURE_ATTEMPTS,
  CONFIRMATION_ATTEMPTS,
  applyRetryGiveUps,
  countPlan,
  decideRetryGiveUps,
  epochCellKey,
  heldForConfirmationRecheck,
  SELLER_RETRY_SPACING_SECONDS,
  sellerRetryDueAt,
  sellerRetryWaitUntil,
  epochModelRows,
  failureBlame,
  mergeEpochRuns,
  CONFIRMATION_RECHECK_SPACING_SECONDS,
  reportCellKey,
  reportKey,
  sharedConfirmationCell,
  splitEpochRuns,
  type EpochCell,
  type RetryGiveUpV1,
  writeEpochSubmissionManifest,
} from './epoch-plan.js'
import type { ModelVerificationTargetResult } from './model-run.js'
import { emptyAuditCostSummary } from './proxy-evidence.js'

const EPOCH = '28'

function result(peerId: string, status: ModelVerificationTargetResult['status'], extra: Partial<ModelVerificationTargetResult> = {}): ModelVerificationTargetResult {
  return {
    peerId, displayName: null, agentId: '1', service: 'svc', status, auditId: `audit-${peerId}-${status}`,
    parsedProbeCount: 10, probeCount: 10, correctProbeCount: 10, incorrectProbeCount: 0, correctRate: 1,
    requestCount: 1, cost: emptyAuditCostSummary(), evidencePath: `/e/${peerId}`, evidenceHash: '0x00', ...extra,
  }
}

function run(runId: string, completedAt: string, summaries: Array<Partial<ModelAuditSummaryV1> & { model: string }>) {
  const manifest = {
    version: 1, kind: 'antseed-verifier-run-manifest', runId, state: 'completed', epoch: EPOCH,
    epochSource: 'onchain', epochStartedAt: '2026-10-28T09:54:21.000Z', epochEndsAt: '2026-10-29T09:54:21.000Z',
    startedAt: completedAt, completedAt, summaryPath: '', modelOrder: summaries.map((entry) => entry.model),
    models: [], failureCount: 0,
  } as VerifierRunManifestV1
  return {
    manifest,
    summaries: summaries.map((entry) => ({
      version: 1, kind: 'antseed-verifier-model-summary', runId, epoch: EPOCH, startedAt: completedAt, completedAt,
      results: [], failures: [], skipped: [], cost: emptyAuditCostSummary(), ...entry,
    }) as ModelAuditSummaryV1),
  }
}

const buyerRefused = {
  code: 'transport_error', source: 'transport', retryable: true, affectedBatchCount: 1, totalBatchCount: 1,
  nextAction: 'retry later', summary: 'Pinned peer 593831042384... is outside your buyer routing policy. Pick a different service',
} as const
const sellerDown = { ...buyerRefused, summary: 'Oops, pinned peer could not complete the request.' }

test('failure blame: our buyer, deposit, payment lock and bank are the auditor; transport and auth are the seller', () => {
  assert.equal(failureBlame(buyerRefused), 'auditor')
  assert.equal(failureBlame({ code: 'payment_lock_timeout' }), 'auditor')
  assert.equal(failureBlame({ code: 'audit_failed' }, 'no probe bank exists for glm-5.3'), 'auditor')
  assert.equal(failureBlame(null, 'BANK_EXHAUSTED: 0 probes not yet assigned to seller aa remain for kimi-k3 epoch 29'), 'auditor')
  assert.equal(failureBlame(null, 'NO_EPOCH_QUESTION_SET: no kimi-k3 question set for epoch 29 has been built'), 'auditor')
  assert.equal(failureBlame(sellerDown), 'seller')
  assert.equal(failureBlame({ code: 'response_auth_invalid', summary: 'channel_id_mismatch' }), 'seller')
  assert.equal(failureBlame({ code: 'malformed_output' }), 'seller')
  assert.equal(failureBlame({ code: 'audit_failed' }, 'something odd'), 'unclear')
  assert.equal(failureBlame(null), 'unclear')
})

test('the latest result per model and seller wins and decides the action', () => {
  const cells = mergeEpochRuns(EPOCH, [
    run('r1', '2026-10-28T20:00:00.000Z', [{
      model: 'm',
      results: [
        result('a', 'SAME'),
        result('b', 'UNDETERMINED', { outcomeReason: buyerRefused }),
        result('c', 'UNDETERMINED', { outcomeReason: sellerDown }),
        result('d', 'UNDETERMINED', { outcomeReason: sellerDown }),
        result('e', 'DIFF'),
        result('f', 'UNDETERMINED'),
        result('g', 'DIFF'),
      ],
      skipped: [{
        peerId: 'h', displayName: null, agentId: '8', service: 'svc', status: 'SKIPPED', code: 'price_above_reference',
        reason: 'too expensive', source: 'preflight', auditId: null, evidencePath: null, evidenceHash: null,
      }],
      failures: [{ peerId: 'i', agentId: '9', service: 'svc', status: 'FAILED', reason: 'no probe bank exists for m' }],
    }]),
    run('r2', '2026-10-28T23:00:00.000Z', [{
      model: 'm',
      results: [
        result('b', 'UNDETERMINED', { outcomeReason: buyerRefused }),
        result('d', 'UNDETERMINED', { outcomeReason: sellerDown }),
      ],
    }]),
  ])
  const action = (peer: string) => cells.get(epochCellKey('m', peer))!
  assert.equal(action('a').action, 'done')
  assert.equal(action('b').action, 'done', 'our buyer refuses it on every attempt: not retried')
  assert.equal(action('b').permanent, true)
  assert.equal(action('b').attempts, 0, 'failures caused by the auditor do not use up the seller\'s retries')
  assert.equal(action('b').auditorAttempts, 2)
  assert.equal(action('c').action, 'retry', 'seller failed once: one retry')
  assert.equal(action('d').action, 'done', 'seller failed twice: finished for this epoch')
  assert.equal(action('e').state, 'diff', 'a first DIFF is final for this auditor; another auditor confirms it')
  assert.equal(action('e').action, 'done')
  assert.equal(action('f').action, 'done', 'answered but too close to call: asking again repeats it')
  assert.equal(action('g').state, 'diff')
  assert.equal(action('g').action, 'done')
  assert.equal(action('h').action, 'audit', 'a price skip is re-evaluated each run')
  assert.equal(action('i').action, 'retry')
  assert.equal(action('i').blame, 'auditor')
  assert.deepEqual(countPlan(cells.values()), { done: 6, retryAuditor: 1, retrySeller: 1, extend: 0, audit: 1 })
})

test('a failure caused by the auditor does not use up the seller\'s retry', () => {
  // Our buyer proxy mixed up request IDs, then the seller timed out once.
  const ourAuthBug = {
    code: 'response_auth_invalid', source: 'response_auth', retryable: true, affectedBatchCount: 21, totalBatchCount: 21,
    nextAction: 'resume audit', summary: 'buyer proxy request ID mismatch (a06e1ead != b7ecb4bc)',
  } as const
  const deadline = { ...sellerDown, code: 'deadline_exceeded', summary: 'seller sent no answer for 600000ms' } as const
  // Runs four hours apart, so each seller failure counts (SELLER_RETRY_SPACING_SECONDS).
  const cell = (...reasons: Array<typeof ourAuthBug | typeof deadline>) => mergeEpochRuns(EPOCH, reasons.map((reason, index) => (
    run(`r${index}`, `2026-10-28T${String(4 * index).padStart(2, '0')}:00:00.000Z`, [{ model: 'm', results: [result('a', 'UNDETERMINED', { outcomeReason: reason })] }])
  ))).get(epochCellKey('m', 'a'))!

  const afterOurBug = cell(ourAuthBug, ourAuthBug, deadline)
  assert.equal(afterOurBug.blame, 'seller')
  assert.equal(afterOurBug.attempts, 1)
  assert.equal(afterOurBug.action, 'retry', 'only one of the three audits was the seller\'s failure')
  assert.equal(cell(ourAuthBug, deadline, deadline).action, 'done', 'two seller failures finish the cell')

  // Failures and runtime skips caused by the auditor are left out too.
  const cells = mergeEpochRuns(EPOCH, [run('r0', '2026-10-28T20:00:00.000Z', [{
    model: 'm',
    failures: [
      { peerId: 'b', agentId: '2', service: 'svc', status: 'FAILED', reason: 'no probe bank exists for m' },
      { peerId: 'c', agentId: '3', service: 'svc', status: 'FAILED', reason: 'seller closed the stream', outcomeReason: sellerDown },
    ],
  }])])
  assert.equal(cells.get(epochCellKey('m', 'b'))!.attempts, 0)
  assert.equal(cells.get(epochCellKey('m', 'c'))!.attempts, 1)
})

test('seller failures less than SELLER_RETRY_SPACING_SECONDS apart count as one, and the retry waits for it', () => {
  // A seller's outage can outlast a retry minutes later.
  const failure = (runId: string, at: string) => run(runId, at, [{
    model: 'm', results: [result('a', 'UNDETERMINED', { outcomeReason: sellerDown })],
  }])
  assert.equal(SELLER_RETRY_SPACING_SECONDS, 30 * 60)
  const close = mergeEpochRuns(EPOCH, [
    failure('r1', '2026-10-28T14:23:00.000Z'),
    failure('r2', '2026-10-28T14:43:00.000Z'),
  ]).get(epochCellKey('m', 'a'))!
  assert.equal(close.attempts, 1)
  assert.equal(close.action, 'retry')
  assert.equal(sellerRetryDueAt(close), Date.parse('2026-10-28T14:43:00.000Z') / 1_000 + SELLER_RETRY_SPACING_SECONDS)
  // An auditor failure has no such wait.
  const ours = mergeEpochRuns(EPOCH, [run('r1', '2026-10-28T14:23:00.000Z', [{
    model: 'm', results: [result('b', 'UNDETERMINED', { outcomeReason: { ...sellerDown, summary: 'seller audit reached its time limit of 3600000ms' } })],
  }])]).get(epochCellKey('m', 'b'))!
  assert.equal(ours.blame, 'auditor')
  assert.equal(sellerRetryDueAt(ours), null)
})

test('an automatic resume of a seller failure waits for the retry spacing; only --resume-run skips it', () => {
  const at = '2026-10-28T14:23:00.000Z'
  const cell = mergeEpochRuns(EPOCH, [run('r1', at, [{
    model: 'm', results: [result('a', 'UNDETERMINED', { outcomeReason: sellerDown })],
  }])]).get(epochCellKey('m', 'a'))!
  const failedAt = Date.parse(at) / 1_000
  const dueAt = failedAt + SELLER_RETRY_SPACING_SECONDS
  // Ten minutes later the retry cell is still an automatic resume candidate, and it waits.
  assert.equal(sellerRetryWaitUntil(cell, failedAt + 600, false), dueAt)
  assert.equal(sellerRetryWaitUntil(cell, dueAt + 1, false), null, 'runs once the spacing has passed')
  assert.equal(sellerRetryWaitUntil(cell, failedAt + 600, true), null, 'an explicit --resume-run repair is not held')
  assert.equal(sellerRetryWaitUntil(undefined, failedAt, false), null)
})

test('the fixed audit deadline of earlier releases was the auditor\'s limit; no answer for the idle limit is the seller\'s', () => {
  assert.equal(failureBlame({ code: 'deadline_exceeded', summary: 'seller audit deadline exceeded after 600000ms' }), 'auditor')
  assert.equal(failureBlame({ code: 'deadline_exceeded', summary: 'seller audit reached its time limit of 3600000ms' }), 'auditor')
  assert.equal(failureBlame({ code: 'deadline_exceeded', summary: 'seller sent no answer for 600000ms' }), 'seller')
})

test('failures caused by the auditor are retried up to AUDITOR_FAILURE_ATTEMPTS times per epoch', () => {
  // Without a limit, a seller our side keeps failing is audited again every run.
  const ourTimeout = {
    code: 'request_timeout', source: 'transport', retryable: true, affectedBatchCount: 17, totalBatchCount: 17,
    nextAction: 'resume audit', summary: 'buyer proxy request timed out after 120000ms',
  } as const
  const cell = (count: number) => mergeEpochRuns(EPOCH, Array.from({ length: count }, (_, index) => (
    run(`r${index}`, `2026-10-28T2${index}:00:00.000Z`, [{ model: 'm', results: [result('a', 'UNDETERMINED', { outcomeReason: ourTimeout })] }])
  ))).get(epochCellKey('m', 'a'))!
  assert.equal(AUDITOR_FAILURE_ATTEMPTS, 3)
  assert.equal(cell(AUDITOR_FAILURE_ATTEMPTS - 1).action, 'retry')
  assert.equal(cell(AUDITOR_FAILURE_ATTEMPTS).action, 'done')
  assert.equal(cell(AUDITOR_FAILURE_ATTEMPTS).attempts, 0, 'still none of the seller\'s retries used')
  // A failure that repeats on every attempt is not retried at all.
  const refused = mergeEpochRuns(EPOCH, [run('r0', '2026-10-28T20:00:00.000Z', [{
    model: 'm',
    failures: [{ peerId: 'b', agentId: '2', service: 'svc', status: 'FAILED', reason: buyerRefused.summary, outcomeReason: buyerRefused }],
  }])]).get(epochCellKey('m', 'b'))!
  assert.equal(refused.blame, 'auditor')
  assert.equal(refused.action, 'done')
})

test('an UNDETERMINED caused by the auditor is never submitted', async () => {
  // Our buyer refuses the seller: its "coverage 0" UNDETERMINED says nothing about the model.
  const directory = await mkdtemp(join(tmpdir(), 'epoch-plan-auditor-'))
  try {
    const runs = [run('r1', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [
      result('a', 'UNDETERMINED', { outcomeReason: buyerRefused }),
      result('b', 'UNDETERMINED', { outcomeReason: sellerDown }),
      result('c', 'SAME'),
    ] }])]
    const state = { epoch: EPOCH, manifests: runs.map((entry) => entry.manifest), cells: mergeEpochRuns(EPOCH, runs) }
    const { writeJsonAtomic } = await import('./atomic-files.js')
    const path = join(directory, 'r1.summary.json')
    await writeJsonAtomic(path, runs[0]!.summaries[0])
    runs[0]!.manifest.models = [{ model: 'm', summaryPath: path } as VerifierRunManifestV1['models'][number]]
    const manifest = await writeEpochSubmissionManifest(directory, state)
    const summary = JSON.parse(await readFile(manifest.models[0]!.summaryPath, 'utf8')) as ModelAuditSummaryV1
    assert.deepEqual(summary.results.map((entry) => entry.peerId), ['b', 'c'], 'the seller\'s own failure and the SAME are submitted')
    assert.deepEqual(summary.failures.map((entry) => entry.peerId), ['a'])
    assert.match(summary.failures[0]!.reason, /^not submitted: UNDETERMINED caused by this auditor .*not retried/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a later SAME replaces an earlier UNDETERMINED, and a later first DIFF replaces a SAME', () => {
  const cells = mergeEpochRuns(EPOCH, [
    run('r1', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [
      result('a', 'UNDETERMINED', { outcomeReason: sellerDown }),
      result('b', 'SAME'),
    ] }]),
    run('r2', '2026-10-28T21:00:00.000Z', [{ model: 'm', results: [
      result('a', 'SAME'),
      result('b', 'DIFF'),
    ] }]),
  ])
  assert.equal(cells.get(epochCellKey('m', 'a'))!.state, 'same')
  assert.equal(cells.get(epochCellKey('m', 'b'))!.state, 'diff')
  const [row] = epochModelRows(cells.values())
  assert.deepEqual({ ...row }, { model: 'm', same: 1, diff: 1, undetermined: 0, closeCalls: 0, failed: 0, skipped: 0, left: 0 })
})

test('runs of another epoch or with a mismatched run id are ignored', () => {
  const other = run('r1', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [result('a', 'SAME')] }])
  other.summaries[0]!.epoch = '27'
  assert.equal(mergeEpochRuns(EPOCH, [other]).size, 0)
})

test('the epoch submission manifest holds the merged result per seller and changes id with each run', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'epoch-plan-'))
  try {
    const runs = [
      run('r1', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [
        result('a', 'UNDETERMINED', { outcomeReason: buyerRefused }),
        result('b', 'SAME'),
      ] }]),
      run('r2', '2026-10-28T21:00:00.000Z', [{ model: 'm', results: [result('a', 'SAME')] }]),
    ]
    const state = { epoch: EPOCH, manifests: runs.map((entry) => entry.manifest), cells: mergeEpochRuns(EPOCH, runs) }
    // Summaries come from disk in the real flow; point the manifests at written files.
    const { writeJsonAtomic } = await import('./atomic-files.js')
    for (const entry of runs) {
      const path = join(directory, `${entry.manifest.runId}.summary.json`)
      await writeJsonAtomic(path, entry.summaries[0])
      entry.manifest.models = [{ model: 'm', summaryPath: path } as VerifierRunManifestV1['models'][number]]
    }
    const manifest = await writeEpochSubmissionManifest(directory, state)
    assert.equal(manifest.epoch, EPOCH)
    assert.equal(manifest.startedAt, '2026-10-28T20:00:00.000Z')
    assert.equal(manifest.completedAt, '2026-10-28T21:00:00.000Z')
    const summary = JSON.parse(await readFile(manifest.models[0]!.summaryPath, 'utf8')) as ModelAuditSummaryV1
    assert.equal(summary.runId, manifest.runId)
    assert.deepEqual(summary.results.map((entry) => [entry.peerId, entry.status]), [['a', 'SAME'], ['b', 'SAME']])
    const fewer = await writeEpochSubmissionManifest(directory, { ...state, manifests: [runs[0]!.manifest] })
    assert.notEqual(fewer.runId, manifest.runId)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a close call waiting for extra questions is pending_extension, not submitted, and counted as left', () => {
  const grey = {
    decisionRule: 'kbf-extension-v1' as const,
    responseAuthVerified: true,
    stats: { selfHamming: 30, selfTotal: 300, targetHamming: 22, targetTotal: 100, selfCoverage: 1, targetCoverage: 1, p0Cp99: 0.155, pValueBinomial: 0.05 },
  }
  const cells = mergeEpochRuns(EPOCH, [
    run('r1', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [
      result('a', 'SAME'),
      result('b', 'SAME', { ...grey, extensionPending: { reason: 'no fresh questions', since: 'x' } }),
    ] }]),
  ])
  const cell = cells.get(epochCellKey('m', 'b'))!
  assert.equal(cell.state, 'pending_extension')
  assert.equal(cell.action, 'extend')
  assert.equal(cell.reason, 'no fresh questions')
  assert.equal(countPlan(cells.values()).extend, 1)
  const [row] = epochModelRows(cells.values())
  assert.deepEqual({ ...row }, { model: 'm', same: 1, diff: 0, undetermined: 0, closeCalls: 1, failed: 0, skipped: 0, left: 1 })
})

test('a confirmation\'s UNDETERMINED from a failure is held and retried up to CONFIRMATION_ATTEMPTS; a close call is not', () => {
  const confirming = (peerId: string, extra: Partial<ModelVerificationTargetResult> = {}) => (
    result(peerId, 'UNDETERMINED', { outcomeReason: sellerDown, confirmsDiff: true, ...extra })
  )
  const attempts = (count: number, last: ModelVerificationTargetResult) => Array.from({ length: count }, (_, index) => (
    run(`r${index}`, `2026-10-28T2${index}:00:00.000Z`, [{ model: 'm', results: [index === count - 1 ? last : confirming(last.peerId)] }])
  ))
  const cell = (runs: ReturnType<typeof run>[], peerId: string) => mergeEpochRuns(EPOCH, runs).get(epochCellKey('m', peerId))!
  assert.equal(CONFIRMATION_ATTEMPTS, 2)

  const first = cell(attempts(1, confirming('a')), 'a')
  assert.equal(first.action, 'retry')
  assert.equal(heldForConfirmationRecheck(first), true)
  const spaced = [0, 4].map((hour, index) => run(`s${index}`, `2026-10-28T0${hour}:00:00.000Z`, [{
    model: 'm', results: [result('a', 'UNDETERMINED', { outcomeReason: sellerDown })],
  }]))
  assert.equal(cell(spaced, 'a').action, 'done')
  // After the last attempt the UNDETERMINED is submitted.
  const last = cell(attempts(2, confirming('a')), 'a')
  assert.equal(last.action, 'done')
  assert.equal(heldForConfirmationRecheck(last), false)
  // A re-check that answers decides the cell.
  assert.equal(cell(attempts(2, result('a', 'DIFF', { confirmsDiff: true })), 'a').state, 'diff')
  // A close call that stayed undecided after its extra questions is final: asking again repeats it.
  const tie = cell(attempts(1, result('a', 'UNDETERMINED', { confirmsDiff: true })), 'a')
  assert.equal(tie.action, 'done')
  assert.equal(heldForConfirmationRecheck(tie), false)
})

test('confirmation attempts are kept per report: each report has its own result, attempts and spacing, first looks apart', () => {
  const confirming = (reportedAt: number, extra: Partial<ModelVerificationTargetResult> = {}) => result('a', 'UNDETERMINED', {
    outcomeReason: sellerDown, confirmsDiff: true, confirming: ['kbf'], confirmingReportedAt: reportedAt, ...extra,
  } as Partial<ModelVerificationTargetResult>)
  const service = confirming(100).service
  const at = (hour: string) => `2026-10-28T${hour}:00.000Z`
  const runs = [
    // Two first looks, then two attempts on report 100, and a result and a failure on report 200.
    run('f0', at('10:00'), [{ model: 'm', results: [result('a', 'UNDETERMINED', { outcomeReason: sellerDown })] }]),
    run('f1', at('14:00'), [{ model: 'm', results: [result('a', 'UNDETERMINED', { outcomeReason: sellerDown })] }]),
    ...[0, 1].map((index) => run(`a${index}`, at(`2${index}:00`), [{ model: 'm', results: [confirming(100)] }])),
    run('b0', at('23:00'), [{ model: 'm', results: [confirming(200)] }]),
    run('b1', at('23:30'), [{ model: 'm', results: [], failures: [{ peerId: 'a', agentId: null, service, status: 'FAILED', reason: 'connection reset', outcomeReason: sellerDown, confirming: ['kbf'], confirmingReportedAt: 200 }] }]),
  ]
  const { ordinary, reports } = splitEpochRuns(EPOCH, runs)
  const cellOf = (report: number) => reports.get(reportCellKey('m', 'a', reportKey(service, report, ['kbf'])))!
  // Report 100: its own two attempts, used up, its own result; first looks never counted on it.
  assert.equal(cellOf(100).attempts, CONFIRMATION_ATTEMPTS)
  assert.equal(cellOf(100).action, 'done')
  assert.equal(cellOf(100).result?.confirmingReportedAt, 100)
  // Report 200 started at zero: one result and one failure of its own, and report 100's result never answers it.
  assert.equal(cellOf(200).attempts, 2)
  assert.equal(cellOf(200).confirmationReport, reportKey(service, 200, ['kbf']))
  assert.equal(cellOf(200).result?.confirmingReportedAt, 200)
  // First looks are their own bucket: two attempts, no report.
  const firstLooks = ordinary.get(epochCellKey('m', 'a'))!
  assert.equal(firstLooks.attempts, 2)
  assert.equal(firstLooks.confirmationReport, undefined)
})

test('a report\'s attempts end only on the seller\'s side: the auditor\'s own failures neither finish nor count', () => {
  const service = result('a', 'SAME').service
  const failure = (reason: typeof sellerDown | typeof buyerRefused) => ({
    peerId: 'a', agentId: null, service, status: 'FAILED' as const, reason: reason.summary, outcomeReason: reason, confirming: ['kbf'] as AuditCheckId[], confirmingReportedAt: 100,
  })
  const cellAfter = (reasons: Array<typeof sellerDown | typeof buyerRefused>) => {
    const runs = reasons.map((reason, index) => run(`f${index}`, `2026-10-28T1${index}:00:00.000Z`, [{ model: 'm', results: [], failures: [failure(reason)] }]))
    return splitEpochRuns(EPOCH, runs).reports.get(reportCellKey('m', 'a', reportKey(service, 100, ['kbf'])))!
  }
  // Three failures of the auditor's own (a buyer routing policy, even a permanent one): still open, none counted.
  const ours = cellAfter([buyerRefused, buyerRefused, buyerRefused])
  assert.deepEqual([ours.attempts, ours.action], [0, 'retry'])
  // One of the seller's, then two of ours: one counted, one attempt left.
  const mixed = cellAfter([sellerDown, buyerRefused, buyerRefused])
  assert.deepEqual([mixed.attempts, mixed.action], [1, 'retry'])
  // Two of the seller's: finished.
  const theirs = cellAfter([sellerDown, sellerDown])
  assert.deepEqual([theirs.attempts, theirs.action], [CONFIRMATION_ATTEMPTS, 'done'])
})

test('an undecided confirmation keeps an auditor-caused cause, and a report\'s auditor-side failure waits before it is tried again', async () => {
  const { settleAuditVerdict } = await import('./close-call.js')
  const { failureBlame } = await import('./failure-blame.js')
  const undecided = (reason: typeof sellerDown | typeof buyerRefused) => settleAuditVerdict(result('a', 'UNDETERMINED', {
    confirming: ['kbf'], questionsStatus: 'UNDETERMINED', questionsOutcomeReason: reason, outcomeReason: reason,
  } as Partial<ModelVerificationTargetResult>))
  // The seller's failure: the confirmation is undecided, and that attempt counts on the seller's side.
  assert.equal(undecided(sellerDown).outcomeReason?.code, 'confirmation_undecided')
  // Our own failure: the decision still says undecided (as submit checks), and its cause is kept apart, so it never
  // counts toward the seller's attempts.
  const ours = undecided(buyerRefused)
  assert.equal(ours.outcomeReason?.code, 'confirmation_undecided')
  assert.equal(failureBlame(ours.undecidedCause), 'auditor')
  const cell = splitEpochRuns(EPOCH, [run('u1', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [{ ...ours, confirmingReportedAt: 100 }] }])])
    .reports.get(reportCellKey('m', 'a', reportKey(ours.service, 100, ['kbf'])))!
  assert.deepEqual([cell.blame, cell.attempts], ['auditor', 0])
  const failed = { state: 'failed' as const, action: 'retry' as const, blame: 'auditor' as const, result: null, attempts: 0, lastAttemptAt: 1_000 }
  assert.equal(sellerRetryDueAt({ ...failed, confirmationReport: 'report' }), 1_000 + CONFIRMATION_RECHECK_SPACING_SECONDS)
  assert.equal(sellerRetryDueAt(failed), null, 'outside a report, as before')
})

test('a confirmation of a FLIPS flag while FLIPS does not count: a SAME, done, when its questions pass; asked again when they are undecided', async () => {
  const { settleAuditVerdict } = await import('./close-call.js')
  const flips = (p: number | null) => ({
    rule: 'flips-v1', model: 'claude-opus-5.5', stage: 'confirm', outcome: 'inconclusive', counted: true, p, score: p === null ? null : 4, reason: 'x',
  })
  const cellOf = (confirming: AuditCheckId[], extra: Partial<ModelVerificationTargetResult>, undecided = true) => {
    const settled = settleAuditVerdict(result('a', 'SAME', { confirming, confirmsDiff: true, questionsStatus: 'SAME', ...extra } as Partial<ModelVerificationTargetResult>))
    assert.equal(settled.outcomeReason?.code === 'confirmation_undecided', undecided)
    return splitEpochRuns(EPOCH, [run('c1', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [{ ...settled, confirmingReportedAt: 100 }] }])])
      .reports.get(reportCellKey('m', 'a', reportKey(settled.service, 100, confirming)))!
  }
  // While the table of which tests count does not count FLIPS (`AUDIT_TEST_COUNTS`), FLIPS decides nothing here, also a
  // score between its bars. With the questions SAME and nothing that counts flagging, the confirmation is a SAME
  // (Alex, 25 November): done after one attempt, and sent, clearing the waiting DIFF.
  assert.equal(AUDIT_TEST_COUNTS.flips.counts, false)
  for (const other of [flips(0.02), flips(null), { ...flips(0.02), probe: true }, { ...flips(0.02), rule: 'flips-v9' }]) {
    const done = cellOf(['flips'], { flips: other } as Partial<ModelVerificationTargetResult>, false)
    assert.deepEqual([done.state, done.attempts, done.action, heldForConfirmationRecheck(done)], ['same', 1, 'done', false], JSON.stringify(other))
  }
  // The questions are undecided too: nothing decided, so it is asked again within its attempts; its last is sent.
  const withQuestions = cellOf(['kbf', 'flips'], { flips: flips(0.02), questionsStatus: 'UNDETERMINED' } as Partial<ModelVerificationTargetResult>)
  assert.deepEqual([withQuestions.attempts, withQuestions.action], [1, 'retry'])
})

test('a confirmation whose close-call extension failed is retried; a decided or non-confirming one is done', () => {
  const extension = (extra: Partial<NonNullable<ModelVerificationTargetResult['extension']>> = {}) => ({
    rule: 'kbf-extension-v2', auditId: 'x', status: 'UNDETERMINED', referenceId: 'ref', probeCount: 10, parsedProbeCount: 10,
    correctProbeCount: 10, responseAuthVerified: true, stats: null, cost: emptyAuditCostSummary(), evidencePath: '/x', evidenceHash: '0x01',
    firstLook: { status: 'UNDETERMINED', pValue: 0.5 },
    pooled: { selfHamming: 0, selfTotal: 0, targetHamming: 0, targetTotal: 0, pValueBinomial: 0.5, verdict: 'UNDETERMINED', verdictReason: null },
    ...extra,
  }) as unknown as NonNullable<ModelVerificationTargetResult['extension']>
  const grey = {
    decisionRule: 'kbf-extension-v1' as const,
    responseAuthVerified: true,
    stats: { selfHamming: 30, selfTotal: 300, targetHamming: 22, targetTotal: 100, selfCoverage: 1, targetCoverage: 1, p0Cp99: 0.155, pValueBinomial: 0.05 },
  }
  // The close call waited for its extra questions in one run and was extended in the next.
  const cell = (last: ModelVerificationTargetResult) => mergeEpochRuns(EPOCH, [
    run('r0', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [result('a', 'UNDETERMINED', { ...grey, confirmsDiff: true, extensionPending: { reason: 'close call', since: '' } } as Partial<ModelVerificationTargetResult>)] }]),
    run('r1', '2026-10-28T21:00:00.000Z', [{ model: 'm', results: [last] }]),
  ]).get(epochCellKey('m', 'a'))!

  // Extra sets that failed (an outcome reason) or answered without verified ResponseAuth.
  const timedOut = cell(result('a', 'UNDETERMINED', { confirmsDiff: true, outcomeReason: sellerDown, extension: extension() }))
  assert.equal(timedOut.action, 'retry')
  assert.equal(heldForConfirmationRecheck(timedOut), true)
  assert.equal(timedOut.attempts, 1, 'the close call and its extra questions are one audit')
  const unverified = cell(result('a', 'UNDETERMINED', { confirmsDiff: true, extension: extension({ responseAuthVerified: false }) }))
  assert.equal(unverified.action, 'retry')
  assert.equal(heldForConfirmationRecheck(unverified), true)
  // A close call still undecided after answering every extra question is final.
  const tie = cell(result('a', 'UNDETERMINED', { confirmsDiff: true, extension: extension() }))
  assert.equal(tie.action, 'done')
  assert.equal(heldForConfirmationRecheck(tie), false)
  // One for both contracts: only the billing test open is final, the questions open are asked again.
  const both = { confirmsDiff: true, confirming: ['kbf', 'billing'] as AuditCheckId[], confirmingReportedAt: 1 }
  const pooledDiff = extension({ pooled: { ...extension().pooled, verdict: 'DIFF' } })
  const billing = (outcome: 'flag' | 'no-result') => ({ billing: { outcome } }) as unknown as Partial<ModelVerificationTargetResult>
  const billingOpen = cell(settleAuditVerdict(result('a', 'UNDETERMINED', { ...both, ...billing('no-result'), extension: pooledDiff })))
  assert.deepEqual([billingOpen.state, billingOpen.action, heldForConfirmationRecheck(billingOpen)], ['undetermined', 'done', false])
  const questionsOpen = cell(settleAuditVerdict(result('a', 'UNDETERMINED', { ...both, ...billing('flag'), questionsOutcomeReason: sellerDown, extension: extension() })))
  assert.deepEqual([questionsOpen.state, questionsOpen.action, heldForConfirmationRecheck(questionsOpen)], ['undetermined', 'retry', true])
  // Not a confirmation: no waiting DIFF depends on it, so a failed extension is not audited again.
  assert.equal(cell(result('a', 'UNDETERMINED', { outcomeReason: sellerDown, extension: extension() })).action, 'done')
})

test('a tokenizer mismatch found by a confirmation that stayed undecided is offered to the submission at once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'epoch-plan-tokenizer-'))
  try {
    const { writeJsonAtomic } = await import('./atomic-files.js')
    const offered = async (tokenizer: object | undefined, reason: typeof sellerDown | typeof buyerRefused) => {
      const last = settleAuditVerdict(result('a', 'UNDETERMINED', {
        confirmsDiff: true, confirming: ['kbf'], confirmingReportedAt: 100, questionsStatus: 'UNDETERMINED', questionsOutcomeReason: reason, outcomeReason: reason,
        inactive: [], ...(tokenizer ? { tokenizerPrecheck: tokenizer } : {}),
      } as Partial<ModelVerificationTargetResult>))
      const runs = [run('r1', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [last] }])]
      const { ordinary: _, reports } = splitEpochRuns(EPOCH, runs)
      const path = join(directory, 'r1.summary.json')
      await writeJsonAtomic(path, runs[0]!.summaries[0])
      runs[0]!.manifest.models = [{ model: 'm', summaryPath: path } as VerifierRunManifestV1['models'][number]]
      const manifest = await writeEpochSubmissionManifest(directory, { epoch: EPOCH, manifests: [runs[0]!.manifest], cells: mergeEpochRuns(EPOCH, runs), reportCells: reports })
      const summary = JSON.parse(await readFile(manifest.models[0]!.summaryPath, 'utf8')) as ModelAuditSummaryV1
      return summary.results.map((entry) => entry.openPartHeld)
    }
    for (const reason of [sellerDown, buyerRefused]) {
      assert.deepEqual(await offered({ outcome: 'mismatch' }, reason), [true])
      assert.deepEqual(await offered(undefined, reason), [])
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a result of the retired DIFF self-recheck that ended UNDETERMINED is audited again', () => {
  const legacy = (status: ModelVerificationTargetResult['status']) => ({
    ...result('a', status),
    recheck: { status: 'SAME', auditId: 'r', evidencePath: '/r', evidenceHash: '0x02' },
  }) as ModelVerificationTargetResult
  const cell = (last: ModelVerificationTargetResult) => (
    mergeEpochRuns(EPOCH, [run('r0', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [last] }])]).get(epochCellKey('m', 'a'))!
  )
  assert.equal(cell(legacy('UNDETERMINED')).action, 'audit')
  // Both checks found DIFF: the result is the first check's DIFF, which is still valid.
  assert.equal(cell(legacy('DIFF')).action, 'done')
})

test('the submission leaves out a held confirmation UNDETERMINED and says why', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'epoch-plan-held-'))
  try {
    const runs = [run('r1', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [
      result('a', 'UNDETERMINED', { outcomeReason: sellerDown, confirmsDiff: true, confirming: ['kbf'], confirmingReportedAt: 100 }),
      result('b', 'UNDETERMINED', { outcomeReason: sellerDown }),
    ] }])]
    const state = { epoch: EPOCH, manifests: runs.map((entry) => entry.manifest), cells: mergeEpochRuns(EPOCH, runs) }
    const { writeJsonAtomic } = await import('./atomic-files.js')
    const path = join(directory, 'r1.summary.json')
    await writeJsonAtomic(path, runs[0]!.summaries[0])
    runs[0]!.manifest.models = [{ model: 'm', summaryPath: path } as VerifierRunManifestV1['models'][number]]
    const manifest = await writeEpochSubmissionManifest(directory, state)
    const summary = JSON.parse(await readFile(manifest.models[0]!.summaryPath, 'utf8')) as ModelAuditSummaryV1
    // Only the ordinary UNDETERMINED is submitted (and retried); the confirmation's waits for its re-check.
    assert.deepEqual(summary.results.map((entry) => entry.peerId), ['b'])
    assert.deepEqual(summary.failures.map((entry) => entry.peerId), ['a'])
    assert.match(summary.failures[0]!.reason, /^held: UNDETERMINED .*\(attempt 1 of 2\)$/)
    // A hold for its report, not a failure: it keeps the report it answers.
    assert.deepEqual([summary.failures[0]!.confirmationHeld, summary.failures[0]!.confirming, summary.failures[0]!.confirmingReportedAt], [true, ['kbf'], 100])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a confirmation made for two contracts still answers the one report left once the other is settled', () => {
  const confirmed = (auditId: string, confirming: AuditCheckId[], reportedAt: number) => result('a', 'SAME', {
    auditId, confirmsDiff: true, confirming, confirmingReportedAt: reportedAt,
  } as Partial<ModelVerificationTargetResult>)
  const cellsOf = (entry: ModelVerificationTargetResult) => ({
    reportCells: splitEpochRuns(EPOCH, [run('r1', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [entry] }])]).reports,
  })
  const service = confirmed('x', ['kbf'], 1).service
  const answered = (entry: ModelVerificationTargetResult, firstChecks: AuditCheckId[], firstReportedAt: number) => (
    sharedConfirmationCell(cellsOf(entry), 'm', 'a', { service, firstChecks, firstReportedAt })?.result?.auditId
  )
  const both = confirmed('both', ['kbf', 'tokens'], 200)
  assert.equal(answered(both, ['tokens'], 200), 'both')
  assert.equal(answered(both, ['kbf'], 100), 'both', 'the KBF V2 report was the earlier one')
  assert.equal(answered(both, ['kbf'], 201), undefined, 'a newer report is another one')
  assert.equal(answered(both, ['billing'], 200), undefined, 'and so is one of other checks')
  // Two checks of one contract are one report: it never answers one of them alone.
  assert.equal(answered(confirmed('flips', ['kbf', 'flips'], 200), ['kbf'], 200), undefined)
})

test('the submission offers each report\'s own decided result after the seller\'s latest, so the one for the report waiting now can be sent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'epoch-plan-reports-'))
  try {
    const confirming = (status: 'DIFF' | 'UNDETERMINED', reportedAt: number, auditId: string) => result('a', status, {
      auditId, confirmsDiff: true, confirming: ['kbf'], confirmingReportedAt: reportedAt, ...(status === 'UNDETERMINED' ? { outcomeReason: sellerDown } : {}),
    } as Partial<ModelVerificationTargetResult>)
    const runs = [
      run('r1', '2026-10-28T20:00:00.000Z', [{ model: 'm', results: [confirming('DIFF', 100, 'audit-for-a')] }]),
      run('r2', '2026-10-28T21:00:00.000Z', [{ model: 'm', results: [confirming('UNDETERMINED', 200, 'audit-for-b')] }]),
    ]
    const { ordinary, reports } = splitEpochRuns(EPOCH, runs)
    const state = { epoch: EPOCH, manifests: runs.map((entry) => entry.manifest), cells: mergeEpochRuns(EPOCH, runs), ordinaryCells: ordinary, reportCells: reports }
    const { writeJsonAtomic } = await import('./atomic-files.js')
    for (const [index, entry] of runs.entries()) {
      const path = join(directory, `r${index + 1}.summary.json`)
      await writeJsonAtomic(path, entry.summaries[0])
      entry.manifest.models = [{ model: 'm', summaryPath: path } as VerifierRunManifestV1['models'][number]]
    }
    const manifest = await writeEpochSubmissionManifest(directory, state)
    const summary = JSON.parse(await readFile(manifest.models[0]!.summaryPath, 'utf8')) as ModelAuditSummaryV1
    // B's latest is held for its re-check; A's own decided DIFF is offered, so submit can send it for A.
    assert.deepEqual(summary.results.map((entry) => entry.auditId), ['audit-for-a'])
    assert.deepEqual(summary.failures.map((entry) => entry.peerId), ['a'])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

const GONE = 'dd'.repeat(20)
const LAST_ATTEMPT = Date.parse('2026-10-28T12:00:00.000Z') / 1_000
const gaveUp = (runId: string): RetryGiveUpV1 => ({
  model: 'm', peerId: GONE, displayName: null, runId, lastAttemptAt: LAST_ATTEMPT, attempts: 1,
  givenUpAt: '2026-10-28T20:00:00.000Z', reason: 'its retry was due and the buyer\'s peers show it no longer offers m',
})

function retryCell(runResult: ModelVerificationTargetResult = result(GONE, 'UNDETERMINED', { outcomeReason: sellerDown })): {
  runs: ReturnType<typeof run>[]
  cells: Map<string, EpochCell>
  cell: EpochCell
} {
  const runs = [run('r1', '2026-10-28T12:00:00.000Z', [{ model: 'm', results: [runResult] }])]
  const cells = mergeEpochRuns(EPOCH, runs)
  return { runs, cells, cell: cells.get(epochCellKey('m', GONE))! }
}

const dueAt = LAST_ATTEMPT + SELLER_RETRY_SPACING_SECONDS

test('giving up a retry: only once it is due, and only when the seller does not offer the model', () => {
  const { cell } = retryCell()
  assert.equal(cell.action, 'retry')
  const decide = (nowSeconds: number, offers: boolean) => decideRetryGiveUps({
    cells: [cell], nowSeconds, offersModel: () => offers, windowClosed: () => false,
  })
  assert.equal(decide(dueAt - 1, false).added.length, 0)
  assert.equal(decide(dueAt, true).added.length, 0)
  const decided = decide(dueAt, false)
  assert.equal(decided.added[0]?.peerId, GONE)
  assert.match(decided.added[0]!.reason, /no longer offers m/)
  assert.deepEqual(decided.entries, decided.added)
})

test('giving up a retry: a seller that offers the model but would be skipped is given up once due, and gets it back only when auditable', () => {
  const { cell } = retryCell()
  const decide = (nowSeconds: number, refusal: string | null) => decideRetryGiveUps({
    cells: [cell], nowSeconds, offersModel: () => true, refusal: () => refusal, windowClosed: () => false,
  })
  const priced = 'priced $3/$15 per 1M, above the m reference $2/$10 · not audited'
  assert.equal(decide(dueAt - 1, priced).added.length, 0)
  assert.equal(decide(dueAt, null).added.length, 0)
  const decided = decide(dueAt, priced)
  assert.equal(decided.added[0]?.peerId, GONE)
  assert.equal(decided.added[0]!.reason, `its retry was due and a run would skip it: ${priced}`)

  const givenUp = { ...cell, action: 'done' as const, givenUp: decided.added[0]! }
  const again = (refusal: string | null) => decideRetryGiveUps({
    cells: [givenUp], nowSeconds: dueAt, offersModel: () => true, refusal: () => refusal, windowClosed: () => false,
  })
  assert.deepEqual(again(priced), { entries: [decided.added[0]!], added: [], restored: [] })
  assert.deepEqual(again(null), { entries: [], added: [], restored: [decided.added[0]!] })
})

test('giving up a retry: a cell with no known last attempt is left alone', () => {
  const { cell } = retryCell()
  const decided = decideRetryGiveUps({
    cells: [{ ...cell, lastAttemptAt: null }], nowSeconds: dueAt, offersModel: () => false, windowClosed: () => false,
  })
  assert.equal(decided.added.length, 0)
})

test('giving up a retry: a close call waiting for its extra questions and an auditor retry are given up too', () => {
  const { cell } = retryCell()
  for (const extra of [{ action: 'extend', state: 'pending_extension' }, { action: 'retry', blame: 'auditor' }] as const) {
    const decided = decideRetryGiveUps({
      cells: [{ ...cell, ...extra }], nowSeconds: dueAt, offersModel: () => false, windowClosed: () => false,
    })
    assert.equal(decided.added.length, 1)
  }
})

test('a given-up cell keeps its verdict and stops counting as left', () => {
  const { cells } = retryCell()
  applyRetryGiveUps(cells, [gaveUp('r1')])
  const cell = cells.get(epochCellKey('m', GONE))!
  assert.equal(cell.state, 'undetermined')
  assert.equal(cell.action, 'done')
  assert.equal(cell.result?.status, 'UNDETERMINED')
  assert.equal(countPlan(cells.values()).retrySeller, 0)
  assert.equal(epochModelRows(cells.values())[0]!.left, 0)
  assert.equal(epochModelRows(cells.values())[0]!.undetermined, 1)
})

test('a newer audit of the seller ends the give-up', () => {
  const { runs } = retryCell()
  // Within the spacing, so the cell still has its retry.
  const later = run('r2', '2026-10-28T12:10:00.000Z', [{
    model: 'm', failures: [{
      peerId: GONE, displayName: null, agentId: '1', service: 'svc', status: 'FAILED', reason: 'x', outcomeReason: sellerDown,
    }],
  }])
  const cells = mergeEpochRuns(EPOCH, [...runs, later])
  applyRetryGiveUps(cells, [gaveUp('r1')])
  const cell = cells.get(epochCellKey('m', GONE))!
  assert.equal(cell.action, 'retry')
  assert.equal(cell.givenUp, undefined)
})

test('a seller listed again gets its retry back, unless the window has closed', () => {
  const { cells } = retryCell()
  applyRetryGiveUps(cells, [gaveUp('r1')])
  const decide = (windowClosed: boolean) => decideRetryGiveUps({
    cells: cells.values(), nowSeconds: dueAt, offersModel: () => true, windowClosed: () => windowClosed,
  })
  assert.deepEqual(decide(false), { entries: [], added: [], restored: [gaveUp('r1')] })
  assert.deepEqual(decide(true), { entries: [gaveUp('r1')], added: [], restored: [] })
  // A confirmation's retry is no part of any window: its returning seller gets it back after the window closed too.
  const report = [...cells.values()].map((cell) => ({ ...cell, confirmationReport: 'svc\u0000100\u0000flips' }))
  assert.deepEqual(decideRetryGiveUps({ cells: report, nowSeconds: dueAt, offersModel: () => true, windowClosed: () => true }),
    { entries: [], added: [], restored: [gaveUp('r1')] })
})

test('a given-up seller\'s UNDETERMINED is submitted unchanged', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'epoch-plan-give-up-'))
  try {
    const { runs, cells } = retryCell()
    applyRetryGiveUps(cells, [gaveUp('r1')])
    const manifest = await writeEpochSubmissionManifest(directory, { epoch: EPOCH, manifests: [runs[0]!.manifest], cells })
    const summary = JSON.parse(await readFile(manifest.models[0]!.summaryPath, 'utf8')) as ModelAuditSummaryV1
    assert.deepEqual(summary.results.map((entry) => entry.status), ['UNDETERMINED'])
    assert.equal(summary.failures.length, 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a seller that delisted during its confirmation holds nothing, and its UNDETERMINED is submitted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'epoch-plan-give-up-'))
  try {
    const { runs, cells, cell } = retryCell(result(GONE, 'UNDETERMINED', { outcomeReason: sellerDown, confirmsDiff: true }))
    assert.equal(heldForConfirmationRecheck(cell), true)
    applyRetryGiveUps(cells, [gaveUp('r1')])
    assert.equal(heldForConfirmationRecheck(cells.get(epochCellKey('m', GONE))!), false)
    assert.equal(epochModelRows(cells.values())[0]!.left, 0)
    const manifest = await writeEpochSubmissionManifest(directory, { epoch: EPOCH, manifests: [runs[0]!.manifest], cells })
    const summary = JSON.parse(await readFile(manifest.models[0]!.summaryPath, 'utf8')) as ModelAuditSummaryV1
    assert.deepEqual(summary.results.map((entry) => entry.status), ['UNDETERMINED'])
    assert.equal(summary.failures.length, 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a close call whose extra questions were published is finished for good, whatever the peer list says', () => {
  const { cell } = retryCell()
  const closeCall: EpochCell = { ...cell, action: 'extend', state: 'pending_extension', result: null }
  for (const offersModel of [() => true, null]) {
    const decided = decideRetryGiveUps({
      cells: [closeCall], nowSeconds: LAST_ATTEMPT + 1, offersModel, windowClosed: () => false, extraQuestionsPublished: () => true,
    })
    assert.equal(decided.added.length, 1)
    assert.equal(decided.added[0]!.extraQuestionsPublished, true)
    assert.match(decided.added[0]!.reason, /extra questions were published before they could be asked/)
  }
  const [entry] = decideRetryGiveUps({
    cells: [closeCall], nowSeconds: LAST_ATTEMPT + 1, offersModel: () => true, windowClosed: () => false, extraQuestionsPublished: () => true,
  }).added
  // Never restored, also while the seller lists the model and no window has closed; and it counts as done.
  const cells = new Map([[epochCellKey('m', GONE), closeCall]])
  applyRetryGiveUps(cells, [entry!])
  assert.equal(cells.get(epochCellKey('m', GONE))!.action, 'done')
  assert.deepEqual(decideRetryGiveUps({
    cells: cells.values(), nowSeconds: LAST_ATTEMPT + 1, offersModel: () => true, windowClosed: () => false,
  }), { entries: [entry], added: [], restored: [] })
  assert.equal(countPlan(cells.values()).extend, 0)
  // A close call on a set still in use is left alone.
  assert.equal(decideRetryGiveUps({
    cells: [closeCall], nowSeconds: LAST_ATTEMPT + 1, offersModel: () => true, windowClosed: () => false, extraQuestionsPublished: () => false,
  }).added.length, 0)
})

test('a confirmation\'s close call whose extra questions were published is an undecided attempt: held, audited again, submitted after the last', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'epoch-plan-published-confirmation-'))
  try {
    const { runs, cell } = retryCell()
    const pending = result(GONE, 'SAME', { confirmsDiff: true, extensionPending: { reason: 'seller busy', since: '2026-10-28T12:00:00.000Z' } })
    const closeCall: EpochCell = { ...cell, action: 'extend', state: 'pending_extension', result: null, pending }
    const decided = decideRetryGiveUps({
      cells: [closeCall], nowSeconds: LAST_ATTEMPT + 1, offersModel: () => true, windowClosed: () => false, extraQuestionsPublished: () => true,
    })
    assert.equal(decided.added[0]?.confirmsDiff, true)
    const at = (attempts: number) => {
      const cells = new Map([[epochCellKey('m', GONE), { ...closeCall, attempts }]])
      applyRetryGiveUps(cells, [{ ...decided.added[0]!, attempts }])
      return cells
    }
    // Attempt 1 of 3: held (not submitted) and audited again, never given up as finished.
    const held = at(1).get(epochCellKey('m', GONE))!
    assert.equal(held.state, 'undetermined')
    assert.equal(held.action, 'retry')
    assert.equal(held.givenUp, undefined)
    assert.equal(heldForConfirmationRecheck(held), true)
    assert.equal(held.result?.outcomeReason?.summary, 'close call left undecided: its extra questions were published before they could be asked')
    const heldManifest = await writeEpochSubmissionManifest(directory, { epoch: EPOCH, manifests: [runs[0]!.manifest], cells: at(1) })
    const heldSummary = JSON.parse(await readFile(heldManifest.models[0]!.summaryPath, 'utf8')) as ModelAuditSummaryV1
    assert.deepEqual(heldSummary.results, [])
    assert.match(heldSummary.failures[0]!.reason, /^held: UNDETERMINED .*\(attempt 1 of 2\)$/)
    // Its record is kept, so the next run plans it the same way.
    assert.deepEqual(decideRetryGiveUps({
      cells: at(1).values(), nowSeconds: LAST_ATTEMPT + 1, offersModel: () => true, windowClosed: () => false, extraQuestionsPublished: () => true,
    }).entries.map((entry) => entry.confirmsDiff), [true])
    // After the last attempt the existing rule applies: its UNDETERMINED is submitted.
    const last = at(CONFIRMATION_ATTEMPTS)
    assert.equal(last.get(epochCellKey('m', GONE))!.action, 'done')
    const lastManifest = await writeEpochSubmissionManifest(directory, { epoch: EPOCH, manifests: [runs[0]!.manifest], cells: last })
    const lastSummary = JSON.parse(await readFile(lastManifest.models[0]!.summaryPath, 'utf8')) as ModelAuditSummaryV1
    assert.deepEqual(lastSummary.results.map((entry) => [entry.confirmsDiff, entry.outcomeReason?.summary]), [[true, held.result?.outcomeReason?.summary]])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a published close call whose run\'s end is unknown is finished like the others', () => {
  const { cell } = retryCell()
  const closeCall: EpochCell = { ...cell, action: 'extend', state: 'pending_extension', result: null, lastAttemptAt: null }
  const [entry] = decideRetryGiveUps({
    cells: [closeCall], nowSeconds: LAST_ATTEMPT + 1, offersModel: () => true, windowClosed: () => false, extraQuestionsPublished: () => true,
  }).added
  assert.equal(entry?.lastAttemptAt, null)
  const cells = new Map([[epochCellKey('m', GONE), closeCall]])
  applyRetryGiveUps(cells, [entry!])
  assert.equal(cells.get(epochCellKey('m', GONE))!.action, 'done')
})

test('a confirmation\'s close call carried on through later runs counts one attempt; every other result counts as before', () => {
  const grey = {
    decisionRule: 'kbf-extension-v1' as const,
    responseAuthVerified: true,
    stats: { selfHamming: 30, selfTotal: 300, targetHamming: 22, targetTotal: 100, selfCoverage: 1, targetCoverage: 1, p0Cp99: 0.155, pValueBinomial: 0.05 },
  }
  const waiting = { extensionPending: { reason: 'seller busy', since: 'x' } }
  // Runs an hour apart, past SELLER_RETRY_SPACING_SECONDS, so spaced seller attempts count too.
  const runs = (results: (index: number) => ModelVerificationTargetResult[]) => [0, 1, 2].map((index) => run(
    `r${index}`, new Date(Date.parse('2026-10-28T12:00:00.000Z') + index * (SELLER_RETRY_SPACING_SECONDS + 3_600) * 1_000).toISOString(),
    [{ model: 'm', results: results(index) }],
  ))
  const attempts = (results: (index: number) => ModelVerificationTargetResult[]) => mergeEpochRuns(EPOCH, runs(results)).get(epochCellKey('m', 'c'))!.attempts
  // The same confirmation close call, carried on twice: one attempt.
  assert.equal(attempts(() => [result('c', 'SAME', { ...grey, ...waiting, confirmsDiff: true, auditId: 'first' })]), 1)
  // Its fresh audits have new audit IDs: each counts.
  assert.equal(attempts((index) => [result('c', 'SAME', { ...grey, ...waiting, confirmsDiff: true, auditId: `audit-${index}` })]), 3)
  // An ordinary confirmation re-check (a decided UNDETERMINED), even under the same ID: each counts, as before.
  assert.equal(attempts(() => [result('c', 'UNDETERMINED', { confirmsDiff: true, outcomeReason: sellerDown, auditId: 'same' })]), 3)
  // A close call that confirms nothing, carried on: counted as before (spaced seller attempts).
  assert.equal(attempts(() => [result('c', 'SAME', { ...grey, ...waiting, auditId: 'first' })]), 3)
})

test('a dry run\'s verifier.testTiming shortens the seller retry and the re-check spacing; without it the rules\' waits stand', () => {
  const timing = { sellerRetrySpacingSeconds: 60, confirmationRecheckSpacingSeconds: 30 }
  const failure = (runId: string, at: string) => run(runId, at, [{
    model: 'm', results: [result('a', 'UNDETERMINED', { outcomeReason: sellerDown })],
  }])
  // Two failures five minutes apart: one attempt by the rules, two once the spacing is a minute.
  const runs = [failure('r1', '2026-10-28T14:23:00.000Z'), failure('r2', '2026-10-28T14:28:00.000Z')]
  assert.equal(mergeEpochRuns(EPOCH, runs).get(epochCellKey('m', 'a'))!.attempts, 1)
  assert.equal(mergeEpochRuns(EPOCH, runs, timing).get(epochCellKey('m', 'a'))!.attempts, 2)
  assert.equal(splitEpochRuns(EPOCH, runs, timing).ordinary.get(epochCellKey('m', 'a'))!.attempts, 2)
  const cell = mergeEpochRuns(EPOCH, [runs[0]!]).get(epochCellKey('m', 'a'))!
  const failedAt = Date.parse('2026-10-28T14:23:00.000Z') / 1_000
  assert.equal(sellerRetryDueAt(cell), failedAt + SELLER_RETRY_SPACING_SECONDS)
  assert.equal(sellerRetryDueAt(cell, timing), failedAt + 60)
  assert.equal(sellerRetryWaitUntil(cell, failedAt + 61, false), failedAt + SELLER_RETRY_SPACING_SECONDS)
  assert.equal(sellerRetryWaitUntil(cell, failedAt + 61, false, timing), null, 'due a minute after the failure')
  // A report's attempt that failed on the auditor's side waits the confirmation re-check spacing.
  const failed = { state: 'failed' as const, action: 'retry' as const, blame: 'auditor' as const, result: null, attempts: 0, lastAttemptAt: 1_000, confirmationReport: 'report' }
  assert.equal(sellerRetryDueAt(failed), 1_000 + CONFIRMATION_RECHECK_SPACING_SECONDS)
  assert.equal(sellerRetryDueAt(failed, timing), 1_030)
  // Only what the test timing sets is shortened.
  assert.equal(sellerRetryDueAt(failed, { sellerRetrySpacingSeconds: 60 }), 1_000 + CONFIRMATION_RECHECK_SPACING_SECONDS)
  assert.equal(sellerRetryDueAt(cell, null), failedAt + SELLER_RETRY_SPACING_SECONDS)
})

test('a dry run\'s verifier.testTiming gives up a gone seller\'s retry once its shortened spacing has passed', () => {
  const { cell } = retryCell()
  const decide = (nowSeconds: number, timing?: { sellerRetrySpacingSeconds: number }) => decideRetryGiveUps({
    cells: [cell], nowSeconds, offersModel: () => false, windowClosed: () => false, timing,
  })
  assert.equal(decide(LAST_ATTEMPT + 60).added.length, 0, 'by the rules, not yet due')
  assert.equal(decide(LAST_ATTEMPT + 60, { sellerRetrySpacingSeconds: 60 }).added.length, 1)
})

test('the epoch\'s merged submission carries a dry run\'s verifier.testTiming, and none without one', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'epoch-test-timing-'))
  try {
    const plain = run('r1', '2026-10-28T12:00:00.000Z', [{ model: 'm', results: [result('a', 'SAME')] }])
    const state = (manifests: VerifierRunManifestV1[]) => ({ epoch: EPOCH, manifests, cells: new Map<string, EpochCell>() })
    assert.equal((await writeEpochSubmissionManifest(directory, state([plain.manifest]))).testTiming, undefined)
    const timed = { ...plain.manifest, runId: 'r2', testTiming: { sellerRetrySpacingSeconds: 60 } }
    assert.deepEqual((await writeEpochSubmissionManifest(directory, state([plain.manifest, timed]))).testTiming, { sellerRetrySpacingSeconds: 60 })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
