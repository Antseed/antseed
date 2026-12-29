import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { verifierVerdict } from '@antseed/node/payments'
import type { AuditPublicationV1, ModelAuditLedgerEntryV1, ModelAuditLedgerV1, PreparedModelAudit } from '../../../verifier/model-audit.js'
import { writeVerifierRunManifest } from '../../../verifier/audit-artifacts.js'
import { modelAuditEvidencePath } from '../../../verifier/model-audit.js'
import { earlierAttemptToCheck, sendModelAudits, warnUnsentPreviousEpoch, type SendLoopDeps } from './submit.js'
import { acquireSubmitLock, waitForSubmitLock } from './submit-workflow.js'

const audit = (evidenceHash: string): PreparedModelAudit => ({
  key: 'model-a',
  evidenceHash,
  evidencePath: modelAuditEvidencePath('/evidence', 'run-1', 'model-a'),
} as PreparedModelAudit)

const entry = (evidenceHash: string, status: ModelAuditLedgerEntryV1['status']): ModelAuditLedgerEntryV1 => ({
  evidenceHash, status,
} as ModelAuditLedgerEntryV1)

test('a retry sends what was prepared now and checks the chain for an earlier attempt\'s other evidence first', () => {
  assert.equal(earlierAttemptToCheck(null, audit('0x02')), null, 'no earlier attempt: nothing to check')
  assert.equal(earlierAttemptToCheck(entry('0x01', 'submitted'), audit('0x02')), null, 'a submitted attempt has its own key')
  assert.equal(earlierAttemptToCheck(entry('0x02', 'pending'), audit('0x02')), null, 'the same evidence is found by its own hash')
  // A pending attempt for {A} and a fresh preparation {A, B}: the fresh one is sent once {A} is known not to be on-chain.
  assert.equal(earlierAttemptToCheck(entry('0x01', 'pending'), audit('0x02')), '0x01')
  assert.equal(earlierAttemptToCheck(entry('0x01', 'failed'), audit('0x02')), '0x01', 'a failed attempt may have been sent too')
  assert.equal(earlierAttemptToCheck(entry('0xAB', 'pending'), audit('0xab')), null, 'hashes compare without case')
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

test('one submit per data dir: a second one gets no lock until the first releases it', async () => {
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

test('a submit waits for an exchange that goes on, and gives up when that takes too long or is stopped', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-submit-wait-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const held = (await acquireSubmitLock(dir))!
  assert.equal(await waitForSubmitLock(dir, undefined, 0), null)
  assert.equal(await waitForSubmitLock(dir, AbortSignal.abort()), null)
  setTimeout(() => held.releaseSync(), 100)
  await (await waitForSubmitLock(dir))!.release()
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
  const entry = ledger.models['model-a']!
  assert.equal(entry.evidenceHash, '0x01', 'still the earlier attempt, so the next submit looks it up again')
  assert.equal(entry.publication?.evidenceHash, '0x01')
  assert.equal(entry.status, 'failed')
  assert.match(entry.error!, /RPC unavailable/)
  assert.equal(tally.failed, 1)
  assert.equal(tally.submitted, 0)
  assert.match(tally.unsent[0]!, /RPC unavailable/)
})

test('publish retires and uploads nothing when the audit could no longer be submitted', async (t) => {
  const { mkdtemp, readdir, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { publish } = await import('./submit.js')
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-publish-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = { kind: 'local-test' as const, directory: join(root, 'published') }
  // An audit without any evidence: going past the check would fail on it, not with the check's own reason.
  await assert.rejects(
    publish(root, join(root, 'banks'), { runId: 'run-1', epoch: '7' }, audit('0x01'), target, async () => { throw new Error('the window is closed') }),
    /^Error: the window is closed$/,
  )
  assert.deepEqual(await readdir(root), [], 'nothing published, and the run lock is released')
})

test('what the last epoch left unsent is told once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'antseed-submit-unsent-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const told = async (): Promise<string[]> => {
    const lines: string[] = []
    await warnUnsentPreviousEpoch(root, 7n, (line) => lines.push(line))
    return lines
  }
  await writeVerifierRunManifest(root, {
    version: 1, kind: 'antseed-verifier-run-manifest', runId: 'run-6', state: 'completed', epoch: '6', epochSource: 'onchain',
    epochStartedAt: '2026-01-01T00:00:00.000Z', epochEndsAt: '2026-01-02T00:00:00.000Z', startedAt: '2026-01-01T01:00:00.000Z',
    completedAt: '2026-01-01T02:00:00.000Z', summaryPath: '/runs/run-6.summary.json', modelOrder: [], models: [], failureCount: 0,
  })
  const [line, ...more] = await told()
  assert.match(line!, /^Epoch 6 ended with results that may never have reached the chain/)
  assert.doesNotMatch(line!, /billing audit window/)
  assert.deepEqual([more, await told()], [[], []])
})
