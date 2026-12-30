import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Wallet } from 'ethers'
import { modelHash, serviceHash, verifierVerdict } from '@antseed/node/payments'
import type { AuditPublicationV1, ModelAuditLedgerEntryV1, ModelAuditLedgerV1, PreparedModelAudit } from '../../../verifier/model-audit.js'
import { modelAuditEvidencePath, prepareModelAudits } from '../../../verifier/model-audit.js'
import { FIXTURE_CONFIG, writeSignedAuditRun } from '../../../verifier/model-audit-fixtures.test-support.js'
import { VerifierEventCache, type RawEventSource } from '../../../verifier/event-cache.js'
import type { ModelAuditedEvent } from '@antseed/node/payments'
import { ChainUnreadableError } from '../../../verifier/errors.js'
import { epochHealth, readVerifierHealth, recordSubmitHealth, updateVerifierHealth, type SubmitReport } from '../../../verifier/health.js'
import { loadBlockTimestamps } from '../../../verifier/pending-confirmations.js'
import { createPublishedFlagReader } from '../../../verifier/same-check.js'
import { webhookBody } from '../../../gateway/alerts/channels.js'
import { verifierIssueEvent } from '../../../gateway/alerts/events.js'
import { checkVerifier, verifierSummary } from '../../../gateway/alerts/verifier.js'
import {
  applyNothingToSend, applySendTallyToReport, earlierAttemptToCheck, everythingOnChain, modelsHeldBack, ownEpochSubmissions,
  readIdleGasTelemetry, readLiveConfirmationDeadline, readSubmitGasTelemetry, recheckAuditBeforeSend, RunInProgressError, recheckStuckSubmitOnIdle, recordSubmitCatch, rereadBalanceAfterSend,
  sameSellerResults, sendModelAudits, shouldRecordSubmitHealth, standingSubmissions, SubmissionCancelledError, unsubmittedModelsFor, withLedgerKey,
  type SendLoopDeps,
} from './submit.js'

const audit = (evidenceHash: string): PreparedModelAudit => ({
  key: 'model-a',
  evidenceHash,
  evidencePath: modelAuditEvidencePath('/evidence', 'run-1', 'model-a'),
} as PreparedModelAudit)

const entry = (evidenceHash: string, status: ModelAuditLedgerEntryV1['status']): ModelAuditLedgerEntryV1 => ({
  evidenceHash, status,
} as ModelAuditLedgerEntryV1)

test('a model audit keeps its ledger key unless that key was already submitted with other evidence', () => {
  assert.equal(withLedgerKey(audit('0x01'), { models: {} }, '/evidence', 'run-1').key, 'model-a')
  assert.equal(
    withLedgerKey(audit('0x01'), { models: { 'model-a': entry('0x01', 'submitted') } }, '/evidence', 'run-1').key,
    'model-a', 'the same evidence is recognised as already submitted',
  )
  assert.equal(
    withLedgerKey(audit('0x02'), { models: { 'model-a': entry('0x01', 'failed') } }, '/evidence', 'run-1').key,
    'model-a', 'a retry re-sends the earlier evidence under its key',
  )
  const next = withLedgerKey(audit('0x03'), {
    models: { 'model-a': entry('0x01', 'submitted'), 'model-a~2': entry('0x02', 'submitted') },
  }, '/evidence', 'run-1')
  assert.equal(next.key, 'model-a~3', 'a later delta of the same epoch submission gets its own key')
  assert.equal(next.evidencePath, modelAuditEvidencePath('/evidence', 'run-1', 'model-a~3'))
})

test('a retry sends what was prepared now and checks the chain for an earlier attempt\'s other evidence first', () => {
  assert.equal(earlierAttemptToCheck(null, audit('0x02')), null, 'no earlier attempt: nothing to check')
  assert.equal(earlierAttemptToCheck(entry('0x01', 'submitted'), audit('0x02')), null, 'a submitted attempt has its own key')
  assert.equal(earlierAttemptToCheck(entry('0x02', 'pending'), audit('0x02')), null, 'the same evidence is found by its own hash')
  // A pending attempt for {A} and a fresh preparation {A, B}: the fresh one is sent once {A} is known not to be on-chain.
  assert.equal(earlierAttemptToCheck(entry('0x01', 'pending'), audit('0x02')), '0x01')
  assert.equal(earlierAttemptToCheck(entry('0x01', 'failed'), audit('0x02')), '0x01', 'a failed attempt may have been sent too')
  assert.equal(earlierAttemptToCheck(entry('0xAB', 'pending'), audit('0xab')), null, 'hashes compare without case')
})

test('earlier evidence replaces a fresh preparation only with exactly the same seller results', () => {
  const result = (agentId: string, extra: Record<string, unknown> = {}) => ({
    agentId, serviceHash: `0x${agentId}`, verdict: 'DIFF', audit: { evidenceHash: `0xe${agentId}` }, flaggedBy: ['kbf'], ...extra,
  }) as never
  assert.equal(sameSellerResults([result('1'), result('2')], [result('2'), result('1')]), true, 'order does not matter')
  // An unsent attempt for {A} must not replace a fresh {A, B}: B would drop out of what is sent.
  assert.equal(sameSellerResults([result('1')], [result('1'), result('2')]), false)
  assert.equal(sameSellerResults([result('1'), result('2')], [result('1')]), false)
  assert.equal(sameSellerResults([result('1')], [result('1', { passedBy: ['tokens'] })]), false, 'every field counts')
  assert.equal(sameSellerResults([result('1')], [result('1', { auditedAt: 7 })]), false, 'the audit time counts')
  assert.equal(sameSellerResults([result('1'), result('1')], [result('1'), result('2')]), false, 'a result twice is not two')
})

test('a submit with nothing to send counts this epoch as sent only when its results are on-chain and none is held', () => {
  assert.equal(everythingOnChain([], 2, 0), true, 'sent by an earlier submit, or found mined now')
  assert.equal(everythingOnChain([], 0, 1), true, 'nothing new to report')
  assert.equal(everythingOnChain(['model-a'], 2, 0), false, 'a held model is still to be sent')
  assert.equal(everythingOnChain([], 0, 0), false, 'nothing of this epoch was ever sent')
})

test('a result that needs a newer audit keeps its model pending when another model is on-chain already', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-superseded-'))
  try {
    const now = 1_800_000_000_000
    const evidenceDir = join(dir, 'evidence')
    const banksDir = join(dir, 'banks')
    const wallet = (): Wallet => new Wallet(Wallet.createRandom().privateKey)
    const [auditor, seller] = [wallet(), wallet()]
    const manifest = await writeSignedAuditRun({ evidenceDir, banksDir, runId: 'run-1', epoch: '7', auditor, audits: [
      { agentId: '1', seller, model: 'model-a', service: 'model-a', verdict: 'DIFF' },
      { agentId: '1', seller, model: 'model-b', service: 'model-b', verdict: 'SAME' },
    ] })
    const { audits, decisions, alreadyOnChain, heldBack } = await prepareModelAudits({
      evidenceDir, banksDir, manifest, auditor: auditor.address, config: FIXTURE_CONFIG,
      resolveAgentOwner: async () => seller.address,
      // This auditor's own newer report on model-a has another verdict; model-b is reported as it is.
      alreadyOnChain: async (model, candidates) => candidates.map(() => (model === modelHash('model-a') ? 'superseded' as const : true)),
    })
    assert.deepEqual([audits, decisions.map((row) => [row.model, row.decision])], [[], [['model-a', 'superseded'], ['model-b', 'already-on-chain']]])

    const epoch = { epoch: '7', endsAt: now / 1_000 + 3_600 }
    await updateVerifierHealth(evidenceDir, () => ({ epoch: epochHealth(undefined, { ...epoch, unsubmittedModels: ['model-a', 'model-b'] }, now) }), now)
    await recordSubmitHealth(evidenceDir, { errors: [{ stage: 'other', error: new Error('refused') }], epoch }, now)
    const held = modelsHeldBack(decisions, heldBack)
    const report: SubmitReport = { errors: [], epoch, unsubmittedModels: unsubmittedModelsFor([], { models: {} }, held) }
    applyNothingToSend(report, { minedNow: false, onChain: everythingOnChain(held, 0, alreadyOnChain.length) })
    assert.equal(report.epochOnChain, false)
    await recordSubmitHealth(evidenceDir, report, now + 60_000)

    const health = (await readVerifierHealth(evidenceDir))!
    assert.deepEqual(health.epoch!.unsubmittedModels, ['model-a'])
    const { issues, recovered } = checkVerifier({ health, watchAlive: true }, now + 60_000)
    assert.deepEqual(issues.map(({ type }) => type).sort(), ['verifier.deadline_risk', 'verifier.submit_failed'])
    assert.ok(!recovered.some(({ type }) => type === 'verifier.deadline_ok'), 'the deadline still stands')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a submission made before the latest auditor revocation no longer stands', () => {
  const submission = (blockNumber: number, logIndex: number, evidenceHash: string) => ({ blockNumber, logIndex, evidenceHash })
  const submissions = [submission(10, 0, '0x01'), submission(20, 3, '0x02'), submission(30, 0, '0x03')]
  const set = (blockNumber: number, logIndex: number, auditor: string, approved: boolean) => ({
    auditor, approved, blockNumber, logIndex, transactionHash: '0x', timestamp: 0,
  })
  assert.deepEqual(standingSubmissions(submissions, []), submissions, 'without revocations every submission stands')
  assert.deepEqual(
    standingSubmissions(submissions, [set(5, 0, '0xc', true), set(20, 1, '0xc', false)]).map((entry) => entry.evidenceHash),
    ['0x02', '0x03'], 'the revocation reset the round for the submission before it, so its evidence can be sent again',
  )
  assert.deepEqual(
    standingSubmissions(submissions, [set(25, 0, '0xd', false)]),
    submissions, 'unapproving an auditor that was never approved resets nothing',
  )
})

test('a submission that timed out says nothing is lost and what happens next', async () => {
  const { describeSubmissionFailure } = await import('./submit.js')
  const timeout = Object.assign(new Error('request timeout (code=TIMEOUT, version=6.16.0)'), { code: 'TIMEOUT' })
  const text = describeSubmissionFailure(timeout)
  assert.match(text, /^not confirmed: the RPC did not answer in time/)
  assert.match(text, /checks the chain first and sends it only if it is not there/)
  assert.match(text, /--rpc-url/)
  assert.match(text, /request timeout \(code=TIMEOUT/)
  assert.match(describeSubmissionFailure(new Error('on-chain epoch unavailable (timed out after 10000 ms)')), /^not confirmed/)
})

test('any other failed submission keeps its reason and says it is retried', async () => {
  const { describeSubmissionFailure } = await import('./submit.js')
  const text = describeSubmissionFailure(new Error('execution reverted: NotApprovedAuditor()'))
  assert.match(text, /^submission failed \(continuing\): execution reverted: NotApprovedAuditor\(\)\./)
  assert.match(text, /tries again/)
})

test('a transaction sent but not mined says it is not sent again while pending', async () => {
  const { describeSubmissionFailure } = await import('./submit.js')
  const { ReceiptWaitTimeoutError } = await import('@antseed/node/payments')
  const text = describeSubmissionFailure(new ReceiptWaitTimeoutError(['0x01', '0x02'], 600_000))
  assert.match(text, /^sent \(0x02\) but not mined within 10 min/)
  assert.match(text, /Nothing is sent again while it is pending/)
  assert.doesNotMatch(text, /unknown whether the transaction was sent/)
})

test('a wallet with a transaction still pending is told apart from one whose last transaction just mined', async () => {
  const { pendingTransactionCount } = await import('./submit.js')
  const counts = (...answers: Array<[number, number] | Error>) => {
    let read = 0
    return {
      provider: {
        getTransactionCount: async (_address: string, tag: string) => {
          const answer = answers[Math.min(Math.floor(read++ / 2), answers.length - 1)]!
          if (answer instanceof Error) throw answer
          return tag === 'pending' ? answer[0] : answer[1]
        },
      },
    } as never
  }
  assert.equal(await pendingTransactionCount(counts([5, 5]), '0x1', 0), 0)
  assert.equal(await pendingTransactionCount(counts([6, 5], [6, 5]), '0x1', 0), 1)
  assert.equal(await pendingTransactionCount(counts([6, 5], [6, 6]), '0x1', 0), 0, 'a node a block behind is read again')
  assert.equal(await pendingTransactionCount(counts(new Error('rpc down')), '0x1', 0), null, 'unreadable is not "nothing pending"')
})

test('the first submit of an epoch warns once about the last epoch\'s runs that were never submitted', async () => {
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { warnUnsentPreviousEpoch } = await import('./submit.js')
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-unsent-'))
  try {
    await mkdir(join(dir, 'runs'), { recursive: true })
    await writeFile(join(dir, 'runs', 'r1.json'), JSON.stringify({
      kind: 'antseed-verifier-run-manifest', runId: `0x${'c'.repeat(64)}`, epoch: '4', completedAt: '2026-11-01T23:50:00.000Z', models: [],
    }))
    const warnings: string[] = []
    assert.deepEqual(
      await warnUnsentPreviousEpoch(dir, 5n, (text) => warnings.push(text)),
      { epoch: '4', summary: '1 run(s) were never submitted in full' },
    )
    assert.equal(await warnUnsentPreviousEpoch(dir, 5n, (text) => warnings.push(text)), null)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /^Epoch 4 ended with results that may never have reached the chain/)
    await warnUnsentPreviousEpoch(dir, 0n, (text) => warnings.push(text))
    assert.equal(warnings.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('right before a send, a result another auditor judged meanwhile, or whose confirmation turn ended, holds the model back', async () => {
  const { recheckAuditBeforeSend } = await import('./submit.js')
  const { VERIFIER_VERDICT, modelHash, serviceHash } = await import('@antseed/node/payments')
  const { opinionKey } = await import('../../../verifier/third-opinion.js')
  const ME = '0x' + '1'.repeat(40)
  const OTHER = '0x' + '2'.repeat(40)
  const model = modelHash('model-a')
  const service = serviceHash('model-a')
  // Its evidence's results matter only to the same-check rule, which this test does not pass.
  const audit = { modelHash: model, results: [{ agentId: 7n, serviceHash: service, verdict: VERIFIER_VERDICT.SAME }], evidence: { results: [] } }
  const report = (verdict: number, reports: number, required: number) => ({
    agentId: 7n, serviceHash: service, auditor: OTHER, modelHash: model, verdict, round: 0, reports, required,
    blockNumber: 10, logIndex: 0, transactionHash: '0x01',
  }) as never
  const none = async () => new Set<string>()

  assert.equal(await recheckAuditBeforeSend({ audit, auditor: ME, readEvents: async () => [], readMyConfirmations: none }), null)
  assert.match(
    await recheckAuditBeforeSend({ audit, auditor: ME, readEvents: async () => [report(VERIFIER_VERDICT.SAME, 1, 1)], readMyConfirmations: none }) ?? '',
    /^1 of its 1 result\(s\) changed since it was prepared \(already judged/,
  )
  const waiting = async () => [report(VERIFIER_VERDICT.DIFF, 1, 2)]
  const mine = async () => new Set([opinionKey(7n, service, model)])
  assert.equal(await recheckAuditBeforeSend({ audit, auditor: ME, readEvents: waiting, readMyConfirmations: mine }), null, 'still this auditor\'s turn')
  assert.match(await recheckAuditBeforeSend({ audit, auditor: ME, readEvents: waiting, readMyConfirmations: none }) ?? '', /waits for its confirmer/)
  await assert.rejects(
    recheckAuditBeforeSend({ audit, auditor: ME, readEvents: async () => { throw new Error('rpc down') }, readMyConfirmations: none }),
    /could not re-read this epoch's reports right before sending \(rpc down\)/,
    'a failed read holds the send back',
  )  // A result this auditor has reported since the preparation (an earlier attempt under another key, mined meanwhile)
  // is not sent a second time.
  const { resultTimeKey } = await import('../../../verifier/model-audit.js')
  const timed = { ...audit, auditedAt: { [resultTimeKey(7n, service)]: 1_800_000_000 } }
  assert.equal(await recheckAuditBeforeSend({ audit: timed, auditor: ME, readEvents: async () => [], readMyConfirmations: none, alreadyOnChain: () => (async (_model: string, candidates: readonly unknown[]) => candidates.map(() => false)) as never }), null)
  assert.match(
    await recheckAuditBeforeSend({ audit: timed, auditor: ME, readEvents: async () => [], readMyConfirmations: none, alreadyOnChain: () => (async (_model: string, candidates: readonly unknown[]) => candidates.map(() => true)) as never }) ?? '',
    /1 result\(s\) this auditor has reported since it was prepared/,
  )
  // A row whose audit time is not known is held, never ordered as the oldest; it is prepared again.
  assert.match(
    await recheckAuditBeforeSend({ audit, auditor: ME, readEvents: async () => [], readMyConfirmations: none, alreadyOnChain: () => (async (_model: string, candidates: readonly unknown[]) => candidates.map(() => false)) as never }) ?? '',
    /1 result\(s\) without a known audit time/,
  )
  // Each row is judged with its own stored audit time, as the preparation judged it (never 0).
  const seen: number[] = []
  await recheckAuditBeforeSend({
    audit: { ...audit, auditedAt: { [resultTimeKey(7n, service)]: 1_800_000_123 } }, auditor: ME, readEvents: async () => [], readMyConfirmations: none,
    alreadyOnChain: () => (async (_model: string, candidates: ReadonlyArray<{ auditedAt: number }>) => { seen.push(...candidates.map((candidate) => candidate.auditedAt)); return candidates.map(() => false) }) as never,
  })
  assert.deepEqual(seen, [1_800_000_123])
})

test('a retry reuses an earlier attempt\'s evidence only for the same results, model and epoch, with its reference files; an unreadable one is never a stop', async () => {
  const { reuseLedgerEvidence } = await import('./submit.js')
  const { canonicalHashBytes32, canonicalJsonStringify } = await import('@antseed/fingerprints')
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const directory = await mkdtemp(join(tmpdir(), 'antseed-submit-reuse-'))
  try {
    const row = { agentId: '7', serviceHash: '0x' + 'ab'.repeat(32), verdict: 'SAME' }
    // A real reference, validated on reuse as everywhere (its content id recomputed).
    const { referenceFixture } = await import('../../../verifier/model-audit-fixtures.test-support.js')
    const kbf = referenceFixture('model-a', 10)
    const document = (extra: Record<string, unknown> = {}) => ({
      version: 1, kind: 'antseed-verifier-model-audit-evidence', model: 'model-a', modelHash: '0x' + 'cd'.repeat(32), epoch: '7',
      results: [row], references: [{ referenceId: kbf.referenceId, queryProfileHash: '0x00', probeCount: kbf.probes.length, path: 'references/ref-1.json' }], ...extra,
    })
    const earlier = document()
    const earlierPath = join(directory, 'earlier', 'evidence.json')
    await mkdir(join(directory, 'earlier', 'references'), { recursive: true })
    await writeFile(earlierPath, canonicalJsonStringify(earlier))
    await writeFile(join(directory, 'earlier', 'references', 'ref-1.json'), JSON.stringify(kbf))
    const fresh = (results = [row], extra: Record<string, unknown> = {}) => {
      const evidence = document({ results, generatedAt: 'now', ...extra })
      return {
        key: 'model-a', model: 'model-a', modelHash: evidence.modelHash, expectedEpoch: 7n, evidence, evidenceHash: canonicalHashBytes32(evidence),
        evidencePath: join(directory, 'fresh.json'), results: [], references: [], auditEvidencePaths: [], referenceEvidence: [],
      } as never
    }
    const ledgerWith = (status: string, evidenceHash = canonicalHashBytes32(earlier), evidencePath = earlierPath) => ({
      version: 1, models: { 'model-a': { status, evidenceHash, evidencePath } },
    }) as never
    // The same results: the earlier evidence is sent, with the reference file it names.
    const [reused] = await reuseLedgerEvidence([fresh()], ledgerWith('pending'))
    assert.equal((reused as { evidenceHash: string }).evidenceHash, canonicalHashBytes32(earlier))
    assert.deepEqual((reused as { references: Array<{ reference: { referenceId: string } }> }).references.map((entry) => entry.reference.referenceId), [kbf.referenceId])
    // A damaged reference file that keeps its id: its content id no longer matches, so no reuse.
    await writeFile(join(directory, 'earlier', 'references', 'ref-1.json'), JSON.stringify({ ...kbf, probes: kbf.probes.map((probe, index) => (index === 0 ? { ...probe, id: 'changed' } : probe)) }))
    const damagedFresh = fresh()
    const [notDamaged] = await reuseLedgerEvidence([damagedFresh], ledgerWith('pending'))
    assert.equal(notDamaged, damagedFresh)
    await writeFile(join(directory, 'earlier', 'references', 'ref-1.json'), JSON.stringify(kbf))
    // Other results, another epoch or model: what was prepared now.
    for (const other of [fresh([{ ...row, verdict: 'DIFF' }]), fresh([row], { epoch: '8' }), fresh([row], { modelHash: '0x' + 'ef'.repeat(32) })]) {
      const [kept] = await reuseLedgerEvidence([other], ledgerWith('pending'))
      assert.equal((kept as { evidenceHash: string }).evidenceHash, (other as { evidenceHash: string }).evidenceHash)
    }
    // An unreadable earlier file, even of a pending entry, is no stop: what was prepared now goes on.
    const prepared = fresh()
    const [fallback] = await reuseLedgerEvidence([prepared], ledgerWith('pending', canonicalHashBytes32(earlier), join(directory, 'missing.json')))
    assert.equal(fallback, prepared)
    // A raw reference exchange file the earlier document names is gone: the whole bundle is not there, so no reuse.
    const incomplete = document({ referenceEvidence: [{ path: 'references/exchanges-gone.jsonl' }] })
    const incompletePath = join(directory, 'earlier', 'incomplete.json')
    await writeFile(incompletePath, canonicalJsonStringify(incomplete))
    const freshAgain = fresh([row], { referenceEvidence: [{ path: 'references/exchanges-gone.jsonl' }] })
    const [notReused] = await reuseLedgerEvidence([freshAgain], ledgerWith('pending', canonicalHashBytes32(incomplete), incompletePath))
    assert.equal(notReused, freshAgain)
    // A raw exchange file that is there but not the recorded bytes: no reuse either.
    await writeFile(join(directory, 'earlier', 'references', 'exchanges.jsonl'), 'other bytes')
    const corrupt = document({ referenceEvidence: [{ path: 'references/exchanges.jsonl', sha256: `sha256:${'00'.repeat(32)}` }] })
    const corruptPath = join(directory, 'earlier', 'corrupt.json')
    await writeFile(corruptPath, canonicalJsonStringify(corrupt))
    const freshThird = fresh([row], { referenceEvidence: [{ path: 'references/exchanges.jsonl', sha256: `sha256:${'00'.repeat(32)}` }] })
    const [notCorrupt] = await reuseLedgerEvidence([freshThird], ledgerWith('pending', canonicalHashBytes32(corrupt), corruptPath))
    assert.equal(notCorrupt, freshThird)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('one submit per data dir: a second one gets no lock until the first releases it', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { acquireSubmitLock } = await import('./submit.js')
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-lock-'))
  try {
    const first = await acquireSubmitLock(dir)
    assert.ok(first)
    assert.equal(await acquireSubmitLock(dir), null)
    first.releaseSync()
    const again = await acquireSubmitLock(dir)
    assert.ok(again)
    await again.release()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// The send loop (`sendModelAudits`) with the chain, files and publisher stood in.
const sendLoop = () => {
  const ledger = { models: {} as Record<string, ModelAuditLedgerEntryV1> } as ModelAuditLedgerV1
  const calls = { lookups: [] as string[], evidence: 0, published: [] as string[], sent: [] as Array<{ evidenceHash: string; evidenceUri: string }>, warned: [] as string[] }
  const looked: Record<string, { transactionHash: string; blockNumber: number } | null | Error> = {}
  const deps: SendLoopDeps = {
    findSubmission: async (value) => {
      calls.lookups.push(value.evidenceHash)
      const found = looked[value.evidenceHash] ?? null
      if (found instanceof Error) throw found
      return found
    },
    writeEvidence: async () => { calls.evidence += 1 },
    publish: async (value) => {
      calls.published.push(value.evidenceHash)
      return { evidenceHash: value.evidenceHash, cid: `cid-${value.evidenceHash}`, uri: `ipfs://cid-${value.evidenceHash}` } as AuditPublicationV1
    },
    writeLedger: async () => {},
    recheckBeforeSend: async () => null,
    submit: async (value, evidenceUri) => {
      calls.sent.push({ evidenceHash: value.evidenceHash, evidenceUri })
      return { transactionHash: `0xtx-${value.evidenceHash}`, blockNumber: 42 }
    },
    warn: (line) => { calls.warned.push(line) },
    log: () => {},
    submitAgain: 'antseed verifier submit --run-id run-1',
  }
  return { ledger, calls, looked, deps }
}
const sendable = (evidenceHash: string): PreparedModelAudit => ({
  ...audit(evidenceHash), model: 'model-a', modelHash: '0x' + 'aa'.repeat(32), expectedEpoch: 3n,
  results: [{ agentId: 7n, serviceHash: '0x' + 'bb'.repeat(32), verdict: verifierVerdict('DIFF') }],
} as unknown as PreparedModelAudit)
const earlierAttempt = (status: ModelAuditLedgerEntryV1['status']): ModelAuditLedgerEntryV1 => ({
  key: 'model-a', model: 'model-a', modelHash: '0x' + 'aa'.repeat(32), evidenceHash: '0x01', evidencePath: '/evidence/earlier.json',
  resultCount: 1, evidenceUri: 'ipfs://cid-0x01', publication: { evidenceHash: '0x01', cid: 'cid-0x01', uri: 'ipfs://cid-0x01' } as AuditPublicationV1,
  status, transactionHash: null, blockNumber: null, error: null, lastAttemptAt: '2026-11-19T00:00:00.000Z',
})

test('send loop: an earlier attempt whose evidence is on chain is recorded, nothing is sent, and the submit asks to be run again', async () => {
  const { ledger, calls, looked, deps } = sendLoop()
  const previous = earlierAttempt('pending')
  ledger.models['model-a'] = previous
  looked['0x01'] = { transactionHash: '0xearlier', blockNumber: 40 }
  const tally = await sendModelAudits([{ audit: sendable('0x02'), previous }], ledger, deps)
  assert.deepEqual(calls.lookups, ['0x01'], 'only the earlier evidence is looked up')
  assert.equal(calls.sent.length, 0)
  assert.equal(calls.evidence, 0, 'the fresh evidence is not even written')
  assert.deepEqual(calls.published, [])
  assert.equal(ledger.models['model-a']!.status, 'submitted')
  assert.equal(ledger.models['model-a']!.evidenceHash, '0x01', 'the entry is the earlier attempt, now on chain')
  assert.equal(ledger.models['model-a']!.transactionHash, '0xearlier')
  assert.equal(ledger.models['model-a']!.blockNumber, 40)
  assert.equal(tally.recovered, 1)
  assert.equal(tally.rerun, 1, 'the rest goes out only with another submit')
  assert.equal(tally.submitted, 0)
  assert.equal(tally.unsent.length, 1)
  assert.match(calls.warned.join('\n'), /antseed verifier submit --run-id run-1/)

  // Newer evidence (0x02) must stay pending in health and report a retry-required failure instead of success.
  const items = [{ audit: sendable('0x02'), previous }]
  assert.deepEqual(unsubmittedModelsFor(items, ledger, []), ['model-a'])
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-health-'))
  try {
    await recordSubmitHealth(dir, { errors: [], unsentPreviousEpoch: { epoch: '2', summary: 'old' } }, 10)
    const report: SubmitReport = { errors: [], epoch: { epoch: '3', endsAt: 10_000 } }
    applySendTallyToReport(report, tally, items, ledger, [])
    assert.equal(report.sent, false, 'recovering an older tx does not count as sending the newer evidence')
    assert.deepEqual(report.unsubmittedModels, ['model-a'])
    await recordSubmitHealth(dir, report, 20)
    const health = (await readVerifierHealth(dir))!
    assert.deepEqual(health.epoch!.unsubmittedModels, ['model-a'])
    assert.equal(health.submit!.ok, false)
    assert.equal(health.submit!.kind, 'failed')
    assert.match(health.submit!.message ?? '', /results left to send/)
    assert.deepEqual(health.submit!.unsentPreviousEpoch, { epoch: '2', summary: 'old' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('watch tick starting with an imminent confirmation clears its deadline alert once submit confirms it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-confirm-'))
  const NOW = Date.UTC(2026, 10, 10, 12)
  const ENDS_AT = NOW / 1_000 + 24 * 3_600
  try {
    // Run recorded one imminent confirmation (<3h left) before auditing.
    await updateVerifierHealth(dir, () => ({
      watch: { pid: 42, intervalMs: 600_000, startedAt: NOW - 60_000, lastTickStartedAt: NOW - 30_000, lastTickFinishedAt: null, tickCount: 1 },
      epoch: epochHealth(undefined, { epoch: '3', endsAt: ENDS_AT, unsubmittedModels: ['model-a'], confirmations: [{ id: 'a', endsAt: NOW / 1_000 + 1_800 }] }, NOW),
    }), NOW)
    const before = (await readVerifierHealth(dir))!
    assert.deepEqual(
      checkVerifier({ health: before, watchAlive: true }, NOW + 1_000).issues.map((issue) => issue.type),
      ['verifier.deadline_risk'],
    )

    // Submit lands the confirmation on-chain and refreshes pending confirmations (now empty).
    const { ledger, deps } = sendLoop()
    const items = [{ audit: sendable('0x02'), previous: null }]
    const tally = await sendModelAudits(items, ledger, deps)
    const report: SubmitReport = { errors: [], epoch: { epoch: '3', endsAt: ENDS_AT } }
    applySendTallyToReport(report, tally, items, ledger, [])
    const refreshed = await readLiveConfirmationDeadline({
      events: [],
      endsAt: ENDS_AT,
      nowSec: Math.floor((NOW + 10_000) / 1_000),
      observedAt: NOW + 10_000,
      pending: async () => [],
      dropSettled: async (entries) => [...entries],
      servicesFor: () => ['model-a'],
    })
    report.confirmations = refreshed.confirmations
    report.confirmationCheckedAt = refreshed.confirmationCheckedAt
    await recordSubmitHealth(dir, report, NOW + 10_000)

    const after = (await readVerifierHealth(dir))!
    assert.deepEqual(after.epoch!.unsubmittedModels, [])
    assert.deepEqual(after.epoch!.confirmations!.map(({ over }) => over), ['settled'])
    const checked = checkVerifier({ health: after, watchAlive: true }, NOW + 11_000)
    assert.deepEqual(checked.issues, [])
    assert.ok(checked.recovered.some((entry) => entry.incidents.some((incident) => incident.includes(':confirmation:a:'))))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a slow failed submit anchors confirmation deadlines to when they were read, not when submit finished', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-slow-confirm-'))
  const READ_AT = Date.UTC(2026, 10, 10, 12, 0)
  const FAILED_AT = READ_AT + 70 * 60_000 // 70 minutes later (slow tx timeout, no post-submit refresh)
  const ENDS_AT = READ_AT / 1_000 + 24 * 3_600
  try {
    // At READ_AT, confirmation has 4h left (outside the 3h warning window).
    const read = await readLiveConfirmationDeadline({
      events: [],
      endsAt: ENDS_AT,
      nowSec: Math.floor(READ_AT / 1_000),
      observedAt: READ_AT,
      pending: async () => [{
        mine: true, model: 'model-a', agentId: 7n, serviceHash: serviceHash('model-a'), modelHash: modelHash('model-a'), round: 1,
        turnEndsAt: Math.floor(READ_AT / 1_000) + 4 * 3_600,
      } as never],
      dropSettled: async (entries) => [...entries],
      servicesFor: () => ['model-a'],
    })
    assert.deepEqual(read.confirmations.map(({ endsAt }) => endsAt), [READ_AT / 1_000 + 4 * 3_600])
    assert.equal(read.confirmationCheckedAt, READ_AT)

    // Send fails after 70 minutes without running the post-submit refresh.
    const report: SubmitReport = {
      errors: [{ error: new Error('receipt timeout') }],
      epoch: { epoch: '3', endsAt: ENDS_AT },
      unsubmittedModels: ['model-a'],
      confirmations: read.confirmations,
      confirmationCheckedAt: read.confirmationCheckedAt,
    }
    await recordSubmitHealth(dir, report, FAILED_AT)
    const health = (await readVerifierHealth(dir))!
    assert.equal(health.epoch!.confirmationCheckedAt, READ_AT, 'must stay anchored to the pre-send read time')
    // At FAILED_AT, only 2h50m remain (<3h warning window), so deadline_risk fires immediately.
    const checked = checkVerifier({ health, watchAlive: true }, FAILED_AT)
    assert.deepEqual(checked.issues.map((issue) => issue.type), ['verifier.submit_failed', 'verifier.deadline_risk'])
    assert.equal(checked.issues[1]!.data['confirmation_remaining_seconds'], 4 * 3_600 - 70 * 60)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('send loop: an earlier attempt not on chain gives way to the fresh evidence, sent with its own publication', async () => {
  const { ledger, calls, deps } = sendLoop()
  const previous = earlierAttempt('failed')
  ledger.models['model-a'] = previous
  const tally = await sendModelAudits([{ audit: sendable('0x02'), previous }], ledger, deps)
  assert.deepEqual(calls.lookups, ['0x01', '0x02'], 'the earlier evidence first, then this evidence')
  assert.deepEqual(calls.published, ['0x02'], 'the earlier publication names other evidence, so this one is published')
  assert.deepEqual(calls.sent, [{ evidenceHash: '0x02', evidenceUri: 'ipfs://cid-0x02' }])
  const entry = ledger.models['model-a']!
  assert.equal(entry.status, 'submitted')
  assert.equal(entry.evidenceHash, '0x02')
  assert.equal(entry.evidenceUri, 'ipfs://cid-0x02')
  assert.equal(entry.publication?.evidenceHash, '0x02')
  assert.equal(entry.transactionHash, '0xtx-0x02')
  assert.equal(entry.blockNumber, 42)
  assert.equal(tally.submitted, 1)
  assert.equal(tally.rerun, 0)
  assert.deepEqual(tally.unsent, [])
})

test('send loop: when the chain cannot be read for an earlier attempt, nothing is sent and its entry stays to be checked again', async () => {
  const { ledger, calls, looked, deps } = sendLoop()
  const previous = earlierAttempt('pending')
  ledger.models['model-a'] = previous
  looked['0x01'] = new Error('RPC unavailable')
  const tally = await sendModelAudits([{ audit: sendable('0x02'), previous }], ledger, deps)
  assert.equal(calls.sent.length, 0)
  assert.equal(calls.evidence, 0)
  assert.deepEqual(calls.published, [])
  assert.equal(tally.failures.length, 1)
  assert.match(String(tally.failures[0]?.error), /could not|RPC unavailable/)
  const entry = ledger.models['model-a']!
  assert.equal(entry.evidenceHash, '0x01', 'still the earlier attempt, so the next submit looks it up again')
  assert.equal(entry.publication?.evidenceHash, '0x01')
  assert.equal(entry.status, 'failed')
  assert.match(entry.error!, /RPC unavailable/)
  assert.equal(tally.failed, 1)
  assert.equal(tally.submitted, 0)
  assert.match(tally.unsent[0]!.detail, /RPC unavailable/)
})

test('this auditor\'s own submissions are read from the epoch\'s first block, not from the contract\'s deployment', async () => {
  const deploymentBlock = 1_000
  const epochFirstBlock = 40_000
  const me = '0x' + '1'.repeat(40)
  const other = '0x' + '2'.repeat(40)
  const modelA = '0x' + 'aa'.repeat(32)
  const modelB = '0x' + 'bb'.repeat(32)
  const submission = (blockNumber: number, auditor: string, modelHash: string, evidenceHash: string): ModelAuditedEvent => ({
    modelHash, auditor, epoch: 7n, evidenceHash, evidenceUri: '', resultCount: 1, blockNumber, logIndex: 0, transactionHash: '0x01',
  })
  const events = [
    submission(5_000, me, modelA, '0x01'), // an earlier epoch: the contract would reject it now
    submission(45_000, me, modelA, '0x02'), // this epoch, e.g. sent by an attempt that crashed before recording it
    submission(46_000, other, modelA, '0x03'),
    submission(47_000, me, modelB, '0x04'),
  ]
  const reads: Array<[number, number]> = []
  const raw: RawEventSource = {
    contractAddress: '0x' + '86'.repeat(20),
    deploymentBlock,
    async queryServiceAudits() { return [] },
    async queryModelAudits(_filter, from = deploymentBlock, to = 'latest') {
      const end = to === 'latest' ? 50_000 : to
      reads.push([from, end])
      return events.filter((event) => event.blockNumber >= from && event.blockNumber <= end)
    },
    async firstBlockAtOrAfter() { return epochFirstBlock },
    async latestBlockNumber() { return 50_000 },
    provider: { getBlock: async (block: number) => ({ timestamp: block * 10, hash: `0x${block.toString(16)}` }) },
  }
  const cache = new VerifierEventCache(raw, null)
  // What `verifier run` and the epoch reads of `submit` leave in the cache: this epoch's window.
  await cache.modelAudits({}, epochFirstBlock)
  reads.length = 0
  const reader = { queryModelAudits: cache.modelAudits.bind(cache) }
  const noAuditorSetEvents = async () => []

  const mine = await ownEpochSubmissions({ reader, auditor: me, epochFirstBlock, auditorSetEvents: noAuditorSetEvents })
  const ofModel = await ownEpochSubmissions({ reader, auditor: me, model: modelA, epochFirstBlock, auditorSetEvents: noAuditorSetEvents })

  const older = reads.filter(([from]) => from < epochFirstBlock)
  assert.deepEqual(older, [], `no ModelAudited read starts before the epoch's first block ${epochFirstBlock} (reads: ${JSON.stringify(reads)})`)
  assert.equal(cache.stats.modelRanges, 3, 'the warm-up, then only the reorg tail once per lookup')
  assert.deepEqual(mine.map((event) => event.evidenceHash), ['0x02', '0x04'], 'this epoch\'s submissions of every model are found')
  assert.deepEqual(ofModel.map((event) => event.evidenceHash), ['0x02'], 'a standing submission of one model is still found')

  // A revocation after it still makes a submission of this epoch stand no longer.
  const revokedAfter = await ownEpochSubmissions({
    reader, auditor: me, epochFirstBlock,
    auditorSetEvents: async () => [
      { auditor: other, approved: true, blockNumber: 2_000, logIndex: 0, transactionHash: '0x', timestamp: 0 },
      { auditor: other, approved: false, blockNumber: 46_500, logIndex: 0, transactionHash: '0x', timestamp: 0 },
    ],
  })
  assert.deepEqual(revokedAfter.map((event) => event.evidenceHash), ['0x04'])
})

test('only standard unscoped submits or watch child submits record shared verifier health', () => {
  assert.equal(shouldRecordSubmitHealth({}), true)
  assert.equal(shouldRecordSubmitHealth({ keystore: '/k.json', fromWatch: true }), true)
  assert.equal(shouldRecordSubmitHealth({ keystore: '/k.json' }), false)
  assert.equal(shouldRecordSubmitHealth({ runId: '0xrun' }), false)
  assert.equal(shouldRecordSubmitHealth({ dryRun: true }), false)
  assert.equal(shouldRecordSubmitHealth({ publishOnly: true }), false)
  assert.equal(shouldRecordSubmitHealth({ auditor: '0x1' }), false)
})

test('readSubmitGasTelemetry marks the buyer identity as signer and skips --dry-run / --publish-only', async () => {
  const address = '0x00000000000000000000000000000000000000Aa'
  let balanceCalls = 0
  const getBalance = async () => { balanceCalls += 1; return 5n }
  assert.deepEqual(await readSubmitGasTelemetry({ skipped: true, address, source: 'keystore', getBalance }), {})
  assert.equal(balanceCalls, 0)
  assert.deepEqual(
    await readSubmitGasTelemetry({ skipped: false, address, source: 'keystore', getBalance }),
    { auditorAddress: address, auditorUsesBuyerIdentity: false, ethBalanceWei: 5n },
  )
  assert.deepEqual(
    await readSubmitGasTelemetry({ skipped: false, address, source: 'data-dir', getBalance }),
    { auditorAddress: address, auditorUsesBuyerIdentity: true, ethBalanceWei: 5n },
  )
})

test('gas alerts and their webhook name no wallet address, whatever signer or older snapshot they come from', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-gas-alert-'))
  const auditorAddress = '0x00000000000000000000000000000000000000Aa'
  const separate = /Top up ETH on Base in the wallet of your separate approved auditor keystore \(verifier\.keystore\).*not the buyer’s wallet/
  try {
    const outOfGas = Object.assign(new Error('insufficient funds for gas'), { code: 'INSUFFICIENT_FUNDS' })
    const check = async (type: string, advice: RegExp) => {
      const snapshot = { health: (await readVerifierHealth(dir))!, watchAlive: true }
      const { issues } = checkVerifier(snapshot, Date.now())
      assert.deepEqual(issues.map((issue) => issue.type), [type])
      assert.doesNotMatch(JSON.stringify(verifierSummary(snapshot, Date.now())), /0x/, 'what the console gets')
      const body = webhookBody(verifierIssueEvent({ id: 'w', name: 'Default' } as never, issues[0]!, null, 0))
      assert.doesNotMatch(body, /0x|auditor_address/)
      assert.match(body, advice)
    }
    for (const [type, errors] of [['verifier.gas_low', []], ['verifier.gas_out', [{ stage: 'transaction' as const, error: outOfGas }]]] as const) {
      // A keystore's signer: a separate wallet, or by mistake a named buyer identity or a buyer whose key is locked. Submit cannot tell.
      await recordSubmitHealth(dir, { errors: [...errors], auditorAddress, auditorUsesBuyerIdentity: false, ethBalanceWei: 1n })
      await check(type, separate)
      // The same from a snapshot an earlier build wrote.
      const old = (await readVerifierHealth(dir))!
      await writeFile(join(dir, 'health.json'), JSON.stringify({ ...old, submit: { ...old.submit, buyerAddressUnknown: true } }))
      await check(type, separate)
      await recordSubmitHealth(dir, { errors: [...errors], auditorAddress, auditorUsesBuyerIdentity: true, ethBalanceWei: 1n })
      await check(type, /Configure a separate approved auditor keystore/)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an audit held right before its send is reported as what happened, and an RPC error only from the second in a row', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-recheck-'))
  try {
    const submitWith = async (recheck: SendLoopDeps['recheckBeforeSend']) => {
      const { ledger, calls, deps } = sendLoop()
      deps.recheckBeforeSend = recheck
      const items = [{ audit: sendable('0x02'), previous: null }]
      const report: SubmitReport = { errors: [] }
      const tally = await sendModelAudits(items, ledger, deps)
      applySendTallyToReport(report, tally, items, ledger, [])
      await recordSubmitHealth(dir, report)
      assert.deepEqual([calls.sent.length, tally.rerun, ledger.models['model-a']], [0, 1, undefined], 'prepared again by the next submit')
      const health = (await readVerifierHealth(dir))!
      return [health.submit!, checkVerifier({ health, watchAlive: true }, Date.now()).issues.map(({ type }) => type)] as const
    }
    const missing = { getBlock: async () => null }
    const reads: Array<() => Promise<unknown>> = [
      async () => { throw Object.assign(new Error('request timeout'), { code: 'TIMEOUT' }) },
      // The RPC answers, but without the block of an earlier report.
      () => loadBlockTimestamps(missing, [10]),
      () => createPublishedFlagReader({ provider: missing } as never, async () => '').blockTimestamp(10),
    ]
    for (const read of reads) {
      const unreadable: SendLoopDeps['recheckBeforeSend'] = (value) => recheckAuditBeforeSend({
        audit: value, auditor: '0x00000000000000000000000000000000000000Aa', readEvents: async () => [],
        readMyConfirmations: async () => { await read(); return new Set() },
      })
      await recordSubmitHealth(dir, { errors: [], sent: true })
      const [first, quiet] = await submitWith(unreadable)
      assert.deepEqual([first.kind, quiet], ['rpc_error', []])
      assert.match(first.message!, /could not re-read this epoch's reports/)
      assert.deepEqual((await submitWith(unreadable))[1], ['verifier.submit_failed'])
    }

    const [held] = await submitWith(async () => '1 of its 1 result(s) changed since it was prepared (agent 4242: the waiting DIFF it answers changed)')
    assert.equal(held.kind, 'failed')
    assert.match(held.message!, /^model-a: not sent: some of its results changed since it was prepared$/, 'which seller it is stays in the local output')
    assert.doesNotMatch(held.message!, /earlier submission/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('declining the interactive submit prompt preserves previous submit health without opening or resolving incidents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-cancel-'))
  try {
    // Previously healthy -> cancel must not raise verifier.submit_failed.
    await recordSubmitHealth(dir, { errors: [] }, 10)
    const cancelFromHealthy: SubmitReport = { errors: [] }
    recordSubmitCatch(cancelFromHealthy, new SubmissionCancelledError())
    assert.equal(cancelFromHealthy.skipped, true)
    await recordSubmitHealth(dir, cancelFromHealthy, 20)
    const afterHealthyCancel = checkVerifier({ health: (await readVerifierHealth(dir))!, watchAlive: true }, 30)
    assert.deepEqual(afterHealthyCancel.issues, [])

    // Previously failed -> cancel must not clear or recover verifier.submit_failed.
    await recordSubmitHealth(dir, { errors: [{ error: new Error('rpc broke') }] }, 40)
    const cancelFromFailed: SubmitReport = { errors: [] }
    recordSubmitCatch(cancelFromFailed, new SubmissionCancelledError())
    await recordSubmitHealth(dir, cancelFromFailed, 50)
    const afterFailedCancel = checkVerifier({ health: (await readVerifierHealth(dir))!, watchAlive: true }, 60)
    assert.deepEqual(afterFailedCancel.issues.map((issue) => issue.type), ['verifier.submit_failed'])
    assert.deepEqual(afterFailedCancel.recovered, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('gas_out classification applies only to transaction errors, never to publication billing errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-stage-'))
  try {
    // Pinata upload billing error containing "insufficient funds" -> submit_failed, never gas_out.
    const pubLoop = sendLoop()
    pubLoop.deps.publish = async () => { throw new Error('Pinata upload failed with HTTP 402: insufficient funds') }
    const pubItems = [{ audit: sendable('0x10'), previous: null }]
    const pubTally = await sendModelAudits(pubItems, pubLoop.ledger, pubLoop.deps)
    assert.equal(pubTally.failures[0]!.stage, 'publish')
    const pubReport: SubmitReport = { errors: [] }
    applySendTallyToReport(pubReport, pubTally, pubItems, pubLoop.ledger, [])
    await recordSubmitHealth(dir, pubReport, 100)
    const pubHealth = (await readVerifierHealth(dir))!
    assert.equal(pubHealth.submit!.kind, 'failed')
    assert.deepEqual(
      checkVerifier({ health: pubHealth, watchAlive: true }, 110).issues.map((issue) => issue.type),
      ['verifier.submit_failed'],
    )

    // Transaction send error containing "insufficient funds" -> gas_out.
    const txLoop = sendLoop()
    txLoop.deps.submit = async () => { throw new Error('insufficient funds for gas * price + value') }
    const txItems = [{ audit: sendable('0x20'), previous: null }]
    const txTally = await sendModelAudits(txItems, txLoop.ledger, txLoop.deps)
    assert.equal(txTally.failures[0]!.stage, 'transaction')
    const txReport: SubmitReport = { errors: [] }
    applySendTallyToReport(txReport, txTally, txItems, txLoop.ledger, [])
    await recordSubmitHealth(dir, txReport, 200)
    const txHealth = (await readVerifierHealth(dir))!
    assert.equal(txHealth.submit!.kind, 'gas_out')
    assert.deepEqual(
      checkVerifier({ health: txHealth, watchAlive: true }, 210).issues.map((issue) => issue.type),
      ['verifier.gas_out'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('idle submit ticks recheck a known stuck transaction and clear it once the wallet has zero pending', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-idle-stuck-'))
  const auditor = '0x00000000000000000000000000000000000000Aa'
  try {
    await recordSubmitHealth(dir, { errors: [], auditorAddress: auditor, pendingTxCount: 1 }, 10)
    await recordSubmitHealth(dir, { errors: [], auditorAddress: auditor, pendingTxCount: 1 }, 20)
    assert.equal((await readVerifierHealth(dir))!.submit!.kind, 'stuck_tx')
    assert.equal((await readVerifierHealth(dir))!.submit!.consecutiveStuckTicks, 2)

    // Unreadable nonce on idle tick keeps stuck_tx open.
    const unreadable: SubmitReport = { errors: [], idle: true, unsubmittedModels: [] }
    await recheckStuckSubmitOnIdle({
      health: await readVerifierHealth(dir), report: unreadable,
      checkPending: async () => null,
    })
    await recordSubmitHealth(dir, unreadable, 30)
    assert.equal((await readVerifierHealth(dir))!.submit!.kind, 'stuck_tx')

    // Still pending keeps stuck_tx open.
    const stillPending: SubmitReport = { errors: [], idle: true, unsubmittedModels: [] }
    await recheckStuckSubmitOnIdle({
      health: await readVerifierHealth(dir), report: stillPending,
      checkPending: async () => 1,
    })
    await recordSubmitHealth(dir, stillPending, 40)
    assert.equal((await readVerifierHealth(dir))!.submit!.kind, 'stuck_tx')
    assert.equal((await readVerifierHealth(dir))!.submit!.consecutiveStuckTicks, 3)

    // Confirmed zero pending clears stuck_tx and triggers verifier.submit_ok recovery.
    const cleared: SubmitReport = { errors: [], idle: true, unsubmittedModels: [] }
    await recheckStuckSubmitOnIdle({
      health: await readVerifierHealth(dir), report: cleared,
      checkPending: async (addr) => { assert.equal(addr, auditor); return 0 },
    })
    assert.equal(cleared.stuckCleared, true)
    await recordSubmitHealth(dir, cleared, 50)
    const afterClear = (await readVerifierHealth(dir))!
    assert.equal(afterClear.submit!.ok, true)
    assert.equal(afterClear.submit!.kind, 'ok')
    assert.deepEqual(
      checkVerifier({ health: afterClear, watchAlive: true }, 60).recovered.map((entry) => entry.type),
      ['verifier.submit_ok'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an idle submit checks only the wallet that sent the pending transaction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-idle-sender-'))
  const buyer = '0x00000000000000000000000000000000000000Aa'
  const keystore = '0x00000000000000000000000000000000000000Bb'
  try {
    const recovered = async () => checkVerifier({ health: (await readVerifierHealth(dir))!, watchAlive: true }, Date.now()).recovered.map(({ type }) => type)
    // Nothing to send: with a signer when a run had results that were all held or sent, without one when no run completed.
    const idle = async (pending: Record<string, number>, signer: Partial<SubmitReport> = {}) => {
      const checked: string[] = []
      const report: SubmitReport = { errors: [], idle: true, ...signer }
      await recheckStuckSubmitOnIdle({
        health: await readVerifierHealth(dir), report, checkPending: async (address) => { checked.push(address); return pending[address]! },
      })
      await recordSubmitHealth(dir, report)
      return [checked, (await readVerifierHealth(dir))!.submit!.kind]
    }
    // Sent with the buyer identity. The operator then switches to a keystore, which has nothing pending.
    await recordSubmitHealth(dir, { errors: [], auditorAddress: buyer, auditorUsesBuyerIdentity: true, pendingTxCount: 1 })
    const pending = { [buyer]: 1, [keystore]: 0 }
    assert.deepEqual(await idle(pending), [[buyer], 'stuck_tx'])
    const switched = { auditorAddress: keystore, auditorUsesBuyerIdentity: false }
    assert.deepEqual(await idle(pending, switched), [[buyer], 'stuck_tx'])
    await recordSubmitHealth(dir, { errors: [{ error: new ChainUnreadableError('no chain') }], ...switched })
    assert.deepEqual(await idle(pending, switched), [[buyer], 'stuck_tx'])
    assert.ok(!(await recovered()).includes('verifier.submit_ok'))
    assert.deepEqual(await idle({ [buyer]: 0 }), [[buyer], 'ok'])
    assert.ok((await recovered()).includes('verifier.submit_ok'))

    // Snapshots of earlier builds do not say who sent it: nothing is checked, and only a real submit ends the incident.
    const old = {
      at: 1, ok: false, consecutiveStuckTicks: 2, consecutiveRpcErrors: 0, pendingTxCount: 1, message: 'x',
      ethBalanceWei: '1500000000000000', ethBalanceAt: 1, auditorAddress: null, usesBuyerIdentity: true, unsentPreviousEpoch: null,
    }
    const writeOld = (submit: object) => writeFile(join(dir, 'health.json'), JSON.stringify({ version: 1, updatedAt: 1, submit: { ...old, ...submit } }))
    await writeOld({ kind: 'stuck_tx' })
    assert.deepEqual(await idle({}), [[], 'stuck_tx'])
    assert.deepEqual(await idle({}, switched), [[], 'stuck_tx'])
    assert.deepEqual(await idle({}, switched), [[], 'stuck_tx'])
    assert.ok(!(await recovered()).includes('verifier.submit_ok'))
    await recordSubmitHealth(dir, { errors: [], ...switched, sent: true })
    assert.ok((await recovered()).includes('verifier.submit_ok'))

    // Nor whose gas ran out: the same balance is no top-up.
    await writeOld({ kind: 'gas_out', pendingTxCount: 0, gasOut: { at: 1, balanceWei: '1500000000000000' } })
    await idle({}, { ...switched, ethBalanceWei: 1_500_000_000_000_000n })
    assert.deepEqual(await recovered(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a submit that held every audit for a run ends no earlier failure, and a stuck transaction only once none is pending', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-held-'))
  try {
    const { ledger, calls, deps } = sendLoop()
    deps.publish = async (value) => { throw new RunInProgressError(value.model) }
    const items = [{ audit: sendable('0x02'), previous: null }]
    const held = async (pending: number) => {
      const report: SubmitReport = { errors: [], auditorAddress: '0x00000000000000000000000000000000000000Aa' }
      applySendTallyToReport(report, await sendModelAudits(items, ledger, deps), items, ledger, [])
      assert.equal(report.idle, true)
      await recheckStuckSubmitOnIdle({ health: await readVerifierHealth(dir), report, checkPending: async () => pending })
      await recordSubmitHealth(dir, report)
      return (await readVerifierHealth(dir))!.submit!.kind
    }
    await recordSubmitHealth(dir, { errors: [{ stage: 'publish', error: new Error('Pinata upload failed with HTTP 401') }] })
    assert.equal(await held(0), 'failed', 'the same credentials were not tried again')
    await recordSubmitHealth(dir, { errors: [], pendingTxCount: 1 })
    assert.equal(await held(1), 'stuck_tx')
    assert.equal(await held(0), 'ok')
    assert.equal(calls.sent.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the balance is read again after a send: a batch that spends a top-up warns, and a failed second reading ends no gas alert', async () => {
  const before = 1_100_000_000_000_000n
  const cases: Array<{ name: string; read: () => Promise<bigint>; submitted?: number; unmined?: boolean; expect: [string[], boolean, string] }> = [
    { name: 'spent below the level', read: async () => 900_000_000_000_000n, expect: [['verifier.gas_low'], false, '900000000000000'] },
    { name: 'still enough', read: async () => 1_050_000_000_000_000n, expect: [[], true, '1050000000000000'] },
    { name: 'the second reading fails', read: async () => { throw new Error('RPC down') }, expect: [[], false, String(before)] },
    { name: 'the second reading hangs', read: () => new Promise(() => undefined), expect: [[], false, String(before)] },
    { name: 'the RPC node is behind', read: async () => before, expect: [[], false, String(before)] },
    { name: 'a transaction is not mined yet', read: async () => before - 1n, unmined: true, expect: [[], false, String(before - 1n)] },
    { name: 'nothing was sent', read: async () => { throw new Error('not read again') }, submitted: 0, expect: [[], true, String(before)] },
  ]
  for (const { name, read, submitted = 1, unmined, expect } of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-balance-'))
    try {
      const gas = async (report: SubmitReport) => {
        await recordSubmitHealth(dir, report)
        const health = (await readVerifierHealth(dir))!
        const { issues, recovered } = checkVerifier({ health, watchAlive: true }, Date.now())
        return [issues.map(({ type }) => type).filter((type) => type.startsWith('verifier.gas')), recovered.some(({ type }) => type === 'verifier.gas_ok'), health.submit!.ethBalanceWei]
      }
      assert.deepEqual(await gas({ errors: [], ethBalanceWei: 1n }), [['verifier.gas_low'], false, '1'])
      const report: SubmitReport = { errors: [], ethBalanceWei: before, sent: submitted > 0 }
      await rereadBalanceAfterSend(report, { submitted, notMined: unmined ? 1 : 0, failures: [] }, read, 20)
      assert.deepEqual(await gas(report), expect, name)
      if (!report.ethBalanceBeforeSend) continue
      assert.equal((await gas({ errors: [], idle: true }))[1], false, `${name}: nor does a later submit that reads no balance`)
      assert.equal((await gas({ errors: [], idle: true, ethBalanceWei: before }))[1], true, `${name}: the next reading does`)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('a gas alert ends with a balance read after the send while the submit failure stays', async () => {
  const enough = 5_000_000_000_000_000n
  const failures = [{ stage: 'transaction' as const, error: new Error('execution reverted') }]
  for (const readAfterSend of [true, false]) {
    const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-mixed-'))
    try {
      const recovered = async (report: SubmitReport) => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        await recordSubmitHealth(dir, report)
        const health = (await readVerifierHealth(dir))!
        assert.equal(health.submit!.kind, 'failed')
        return checkVerifier({ health, watchAlive: true }, Date.now()).recovered.some(({ type }) => type === 'verifier.gas_ok')
      }
      await recordSubmitHealth(dir, { errors: [], ethBalanceWei: 1n })
      // One model sent, another failed.
      const report: SubmitReport = { errors: [...failures], sent: true, ethBalanceWei: enough }
      await rereadBalanceAfterSend(report, { submitted: 1, notMined: 0, failures }, async () => {
        if (!readAfterSend) throw new Error('RPC down')
        return enough - 1n
      })
      assert.equal(await recovered(report), readAfterSend)
      if (!readAfterSend) assert.equal(await recovered({ errors: [], idle: true, ethBalanceWei: enough }), true, 'a submit with only held work reads the balance')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('a submit with nothing to send reports no gas, stuck or failed alert as over, also when this epoch is on-chain already', async () => {
  const auditor = '0x00000000000000000000000000000000000000Aa'
  const enoughEth = 1_500_000_000_000_000n
  const nothingToSend = (minedNow: boolean, ethBalanceWei = enoughEth): SubmitReport => {
    const report: SubmitReport = { errors: [], auditorAddress: auditor, ethBalanceWei, unsubmittedModels: [] }
    applyNothingToSend(report, { minedNow, onChain: true })
    return report
  }
  const gasOut = { stage: 'transaction' as const, error: new Error('insufficient funds for gas * price + value') }
  const cases: Array<[string, SubmitReport, string]> = [
    ['gas_out', { errors: [gasOut] }, 'verifier.gas_ok'],
    ['stuck_tx', { errors: [], pendingTxCount: 1 }, 'verifier.submit_ok'],
    ['failed', { errors: [{ stage: 'publish', error: new Error('Pinata is down') }] }, 'verifier.submit_ok'],
  ]
  for (const [kind, before, recovery] of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-nothing-'))
    try {
      const after = async (report: SubmitReport) => {
        const health = await readVerifierHealth(dir)
        if (report.idle) await recheckStuckSubmitOnIdle({ health, report, checkPending: async () => 1 })
        await recordSubmitHealth(dir, report)
        const now = (await readVerifierHealth(dir))!
        return [now.submit!.kind, checkVerifier({ health: now, watchAlive: true }, Date.now()).recovered.some((entry) => entry.type === recovery)]
      }
      await recordSubmitHealth(dir, { ...before, auditorAddress: auditor, ethBalanceWei: enoughEth })
      // A failure whose results are on-chain is no problem any more, but nothing proved that sending works.
      assert.deepEqual(await after(nothingToSend(false)), [kind === 'failed' ? 'ok' : kind, false], `${kind} is not reported as over`)
      assert.deepEqual(await after(nothingToSend(true)), ['ok', true], `${kind} ends once a transaction is found mined`)
      if (kind !== 'gas_out') continue
      await recordSubmitHealth(dir, { ...before, auditorAddress: auditor, ethBalanceWei: enoughEth })
      assert.deepEqual(await after(nothingToSend(false, 2n * enoughEth)), ['ok', true], 'gas_out ends with a top-up')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('a confirmed send with enough ETH left ends an out-of-gas alert, though another model of the batch failed', async () => {
  const enough = 2_000_000_000_000_000n
  const outOfGas = { stage: 'transaction' as const, error: new Error('insufficient funds for gas * price + value') }
  const reverted = { stage: 'transaction' as const, error: new Error('execution reverted') }
  const cases: Array<{ name: string; failure: typeof reverted; after: () => Promise<bigint>; ends: boolean }> = [
    { name: 'enough left', failure: reverted, after: async () => enough - 1n, ends: true },
    { name: 'too little left', failure: reverted, after: async () => 1n, ends: false },
    { name: 'not read again', failure: reverted, after: async () => { throw new Error('RPC down') }, ends: false },
    { name: 'the next one cannot pay', failure: outOfGas, after: async () => enough - 1n, ends: false },
  ]
  for (const { name, failure, after, ends } of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-gas-out-'))
    try {
      const wallet = { auditorAddress: '0x00000000000000000000000000000000000000Aa', ethBalanceWei: enough }
      await recordSubmitHealth(dir, { errors: [outOfGas], ...wallet })
      const report: SubmitReport = { errors: [failure], sent: true, ...wallet }
      await rereadBalanceAfterSend(report, { submitted: 1, notMined: 0, failures: [failure] }, after)
      await recordSubmitHealth(dir, report)
      const { issues, recovered } = checkVerifier({ health: (await readVerifierHealth(dir))!, watchAlive: true }, Date.now())
      assert.equal(!issues.some(({ type }) => type === 'verifier.gas_out'), ends, name)
      assert.equal(recovered.some(({ type }) => type === 'verifier.gas_ok'), ends, name)
      if (ends) assert.deepEqual(issues.map(({ type }) => type), ['verifier.submit_failed'], 'the other failure is still reported')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('the balance of a submit without a run is best effort: an unknown address, a failed read or a hanging one records none', async () => {
  const address = '0x00000000000000000000000000000000000000Aa'
  const signer = async () => ({ address, source: 'keystore' as const })
  assert.deepEqual(await readIdleGasTelemetry(signer, async () => 5n), { auditorAddress: address, auditorUsesBuyerIdentity: false, ethBalanceWei: 5n })
  const unread = async (): Promise<bigint> => { throw new Error('not read') }
  assert.deepEqual(await readIdleGasTelemetry(async () => null, unread), {})
  assert.deepEqual(await readIdleGasTelemetry(async () => { throw new Error('locked') }, unread), {})
  assert.deepEqual(await readIdleGasTelemetry(signer, unread), {})
  assert.deepEqual(await readIdleGasTelemetry(signer, () => new Promise(() => undefined), 10), {})
})
