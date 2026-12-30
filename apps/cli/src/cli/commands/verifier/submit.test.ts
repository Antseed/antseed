import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Wallet } from 'ethers'
import { modelHash, verifierVerdict } from '@antseed/node/payments'
import type { AuditPublicationV1, ModelAuditLedgerEntryV1, ModelAuditLedgerV1, PreparedModelAudit } from '../../../verifier/model-audit.js'
import { modelAuditEvidencePath, prepareModelAudits } from '../../../verifier/model-audit.js'
import { FIXTURE_CONFIG, writeSignedAuditRun } from '../../../verifier/model-audit-fixtures.test-support.js'
import { VerifierEventCache, type RawEventSource } from '../../../verifier/event-cache.js'
import type { ModelAuditedEvent } from '@antseed/node/payments'
import { ChainUnreadableError } from '../../../verifier/errors.js'
import { epochHealth, readVerifierHealth, recordSubmitHealth, updateVerifierHealth, type SubmitReport } from '../../../verifier/health.js'
import { loadBlockTimestamps } from '../../../verifier/pending-confirmations.js'
import { createPublishedFlagReader } from '../../../verifier/same-check.js'
import { checkVerifier } from '../../../gateway/alerts/verifier.js'
import {
  applyNothingToSend, applySendTallyToReport, earlierAttemptToCheck, everythingOnChain, modelsHeldBack, ownEpochSubmissions, recheckAuditBeforeSend, RunInProgressError,
  recheckStuckSubmitOnIdle, recordSubmitCatch, sameSellerResults, sendModelAudits, shouldRecordSubmitHealth, standingSubmissions, SubmissionCancelledError, unsubmittedModelsFor,
  withLedgerKey, type SendLoopDeps,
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
    await updateVerifierHealth(evidenceDir, () => ({ epoch: epochHealth(undefined, { ...epoch, unsubmittedModels: ['model-a', 'model-b'] }) }), now)
    await recordSubmitHealth(evidenceDir, { errors: [{ stage: 'other', error: new Error('refused') }], epoch }, now)
    const held = modelsHeldBack(decisions, heldBack)
    const report: SubmitReport = { errors: [], epoch, unsubmittedModels: unsubmittedModelsFor([], { models: {} }, held) }
    applyNothingToSend(report, { minedNow: false, onChain: everythingOnChain(held, 0, alreadyOnChain.length) })
    assert.equal(report.epochOnChain, false)
    await recordSubmitHealth(evidenceDir, report, now + 60_000)

    const health = (await readVerifierHealth(evidenceDir))!
    assert.deepEqual(health.epoch!.unsubmittedModels, ['model-a'])
    const { issues } = checkVerifier({ health, watchAlive: true }, now + 60_000)
    assert.deepEqual(issues.map(({ type }) => type).sort(), ['verifier.deadline_risk', 'verifier.submit_failed'])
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
    assert.match(health.submit!.message ?? '', /^model-a: some results are not sent yet/)
    assert.deepEqual(health.submit!.unsentPreviousEpoch, { epoch: '2', summary: 'old' })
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
      assert.deepEqual([first.kind, first.message, quiet], ['rpc_error', 'model-a: the Base RPC did not answer', []])
      assert.deepEqual((await submitWith(unreadable))[1], ['verifier.submit_failed'])
    }

    const [held] = await submitWith(async () => '1 of its 1 result(s) changed since it was prepared (agent 4242: the waiting DIFF it answers changed)')
    assert.deepEqual([held.kind, held.message], ['failed', 'model-a: some results are not sent yet; the next submit prepares them again'], 'which seller it is stays in the local output')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('declining the submit prompt keeps the last outcome', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-cancel-'))
  try {
    for (const errors of [[], [{ stage: 'publish' as const, error: new Error('x') }]]) {
      await recordSubmitHealth(dir, { errors, sent: true }, 10)
      const before = (await readVerifierHealth(dir))!.submit!
      const cancelled: SubmitReport = { errors: [] }
      recordSubmitCatch(cancelled, new SubmissionCancelledError())
      await recordSubmitHealth(dir, cancelled, 20)
      assert.deepEqual((await readVerifierHealth(dir))!.submit, { ...before, at: 20 })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('send loop: a failure says which step and model it stopped', async () => {
  const fail = async () => { throw new Error('insufficient funds') }
  for (const [stage, change] of [['publish', { publish: fail }], ['transaction', { submit: fail }], ['other', { writeEvidence: fail }]] as const) {
    const { ledger, deps } = sendLoop()
    const { failures } = await sendModelAudits([{ audit: sendable('0x10'), previous: null }], ledger, { ...deps, ...change })
    assert.deepEqual(failures.map((failure) => [failure.stage, failure.model]), [[stage, 'model-a']])
  }
})

test('an idle submit checks only the wallet that sent the pending transaction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-idle-sender-'))
  const buyer = '0x00000000000000000000000000000000000000Aa'
  const keystore = '0x00000000000000000000000000000000000000Bb'
  try {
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
    await recordSubmitHealth(dir, { errors: [{ stage: 'other', error: new ChainUnreadableError('no chain') }], ...switched })
    assert.deepEqual(await idle(pending, switched), [[buyer], 'stuck_tx'])
    assert.deepEqual(await idle({ [buyer]: 0 }), [[buyer], 'ok'])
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

test('a submit with nothing to send ends no gas or stuck problem, also when this epoch is on-chain already', async () => {
  const auditorAddress = '0x00000000000000000000000000000000000000Aa'
  const enoughEth = 1_500_000_000_000_000n
  const cases: Array<[string, SubmitReport]> = [
    ['gas_out', { errors: [{ stage: 'transaction', error: new Error('insufficient funds for gas * price + value') }] }],
    ['stuck_tx', { errors: [], pendingTxCount: 1 }],
    ['failed', { errors: [{ stage: 'publish', error: new Error('Pinata is down') }] }],
  ]
  for (const [kind, before] of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-nothing-'))
    try {
      const nothingToSend = async (minedNow: boolean, ethBalanceWei = enoughEth) => {
        const report: SubmitReport = { errors: [], auditorAddress, ethBalanceWei, unsubmittedModels: [] }
        applyNothingToSend(report, { minedNow, onChain: true })
        if (report.idle) await recheckStuckSubmitOnIdle({ health: await readVerifierHealth(dir), report, checkPending: async () => 1 })
        await recordSubmitHealth(dir, report)
        return (await readVerifierHealth(dir))!.submit!.kind
      }
      await recordSubmitHealth(dir, { ...before, auditorAddress, ethBalanceWei: enoughEth })
      assert.equal(await nothingToSend(false), kind === 'failed' ? 'ok' : kind, 'only a failure whose results are on-chain is no problem any more')
      assert.equal(await nothingToSend(true), 'ok', `${kind} ends once a transaction is found mined`)
      if (kind !== 'gas_out') continue
      await recordSubmitHealth(dir, { ...before, auditorAddress, ethBalanceWei: enoughEth })
      assert.equal(await nothingToSend(false, 2n * enoughEth), 'ok', 'gas_out ends with a top-up')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})
