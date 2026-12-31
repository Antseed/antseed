import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { epochSubmissionRunId } from './epoch-plan.js'
import {
  markUnsentReported, recordSubmitOutcome, recordSubmittedRuns, unsentEpochRuns, unsentEpochRunsMessage, unsentEpochRunsSummary,
} from './epoch-submission-record.js'
import { modelAuditLedgerPath } from './model-audit.js'

async function withEvidenceDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-epoch-record-'))
  try {
    await body(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function writeRun(dir: string, epoch: string, runId: string, completedAt: string, models: Array<{ model: string; resultCount?: number }> = []): Promise<void> {
  await mkdir(join(dir, 'runs'), { recursive: true })
  await writeFile(join(dir, 'runs', `${runId}.json`), JSON.stringify({
    version: 1, kind: 'antseed-verifier-run-manifest', runId, state: 'completed', epoch, epochSource: 'onchain',
    startedAt: completedAt, completedAt, models, modelOrder: [],
  }))
}

const A = `0x${'a'.repeat(64)}`
const B = `0x${'b'.repeat(64)}`

test('an epoch whose runs were all submitted has nothing unsent', () => withEvidenceDir(async (dir) => {
  await writeRun(dir, '7', A, '2026-11-01T10:00:00.000Z')
  await writeRun(dir, '7', B, '2026-11-01T12:00:00.000Z')
  await recordSubmittedRuns(dir, '7', [A])
  await recordSubmittedRuns(dir, '7', [A, B])
  assert.equal(await unsentEpochRuns(dir, '7'), null)
}))

test('a run that finished after the last successful submit is reported as unsent, once', () => withEvidenceDir(async (dir) => {
  await writeRun(dir, '7', A, '2026-11-01T10:00:00.000Z')
  await writeRun(dir, '7', B, '2026-11-01T23:30:00.000Z')
  await recordSubmittedRuns(dir, '7', [A])

  const unsent = await unsentEpochRuns(dir, '7')
  assert.deepEqual(unsent, { epoch: '7', runIds: [B], lastCompletedAt: '2026-11-01T23:30:00.000Z', outstanding: null })
  const message = unsentEpochRunsMessage(unsent!)
  assert.match(message, /^Epoch 7 ended with results that may never have reached the chain, and those are lost/)
  assert.match(message, /1 run\(s\) were not covered by a submit that sent everything \(0xbbbbbbbb/)
  assert.match(message, /reported once/)

  await markUnsentReported(dir, '7')
  assert.equal(await unsentEpochRuns(dir, '7'), null, 'watch calls submit every tick; the warning is printed once')
  await recordSubmittedRuns(dir, '7', [A])
  assert.equal(await unsentEpochRuns(dir, '7'), null, 'recording again keeps the reported mark')
}))

test('a model a run finishes after a submit covered the run is unsent until a submit read it too', () => withEvidenceDir(async (dir) => {
  const at = '2026-11-01T10:00:00.000Z'
  const [a, b] = [{ model: 'model-a', resultCount: 1 }, { model: 'model-b', resultCount: 1 }]
  const unsent = async () => (await unsentEpochRuns(dir, '7'))?.runIds ?? null
  await writeRun(dir, '7', A, at, [a])
  await recordSubmittedRuns(dir, '7', [A])
  assert.equal(await unsent(), null)
  await writeRun(dir, '7', A, at, [a, { model: 'model-c', resultCount: 0 }])
  assert.equal(await unsent(), null, 'a model without a result has nothing to lose')
  await writeRun(dir, '7', A, at, [a, b])
  assert.deepEqual(await unsent(), [A])
  await recordSubmitOutcome(dir, '7', [A], [], { runs: [{ runId: A, models: [a] as never }] })
  assert.deepEqual(await unsent(), [A], 'the submit read the run before model-b')
  await recordSubmitOutcome(dir, '7', [A], [], { runs: [{ runId: A, models: [a, b] as never }] })
  assert.equal(await unsent(), null)

  // A record of an earlier CLI names no models, so its runs stay covered.
  await writeFile(join(dir, 'epochs', '7', 'submission', 'submitted-runs.json'), JSON.stringify({ version: 1, epoch: '7', runIds: [A] }))
  assert.equal(await unsent(), null)
}))

test('an epoch with no submit at all reports every run, and one with no runs reports nothing', () => withEvidenceDir(async (dir) => {
  await writeRun(dir, '7', A, '2026-11-01T10:00:00.000Z')
  assert.deepEqual((await unsentEpochRuns(dir, '7'))?.runIds, [A])
  assert.equal(await unsentEpochRuns(dir, '8'), null)
}))

test('a data dir from before the record counts as submitted when the merged submission\'s ledger is complete', () => withEvidenceDir(async (dir) => {
  await writeRun(dir, '7', A, '2026-11-01T10:00:00.000Z')
  await writeRun(dir, '7', B, '2026-11-01T12:00:00.000Z')
  const ledger = modelAuditLedgerPath(dir, epochSubmissionRunId('7', [A, B]), 8453n, `0x${'1'.repeat(40)}`)
  await mkdir(join(ledger, '..'), { recursive: true })

  await writeFile(ledger, JSON.stringify({ models: { 'model-a': { status: 'submitted' }, 'model-b': { status: 'failed' } } }))
  assert.deepEqual((await unsentEpochRuns(dir, '7'))?.runIds, [A, B], 'a failed model is not submitted')

  await writeFile(ledger, JSON.stringify({ models: { 'model-a': { status: 'submitted' }, 'model-b': { status: 'submitted' } } }))
  assert.equal(await unsentEpochRuns(dir, '7'), null)
}))

test('what the last submit left unsent is named, and held-back results do not count as submitted', () => withEvidenceDir(async (dir) => {
  await writeRun(dir, '7', A, '2026-11-01T10:00:00.000Z')
  // A submit with nothing to send while the window is still open: the run is not covered.
  await recordSubmitOutcome(dir, '7', [A], [{ model: 'claude-opus-5.5', detail: 'claude-opus-5.5 12: its audit window is still open' }], { now: new Date('2026-11-01T11:00:00.000Z') })
  const held = await unsentEpochRuns(dir, '7')
  assert.deepEqual(held?.runIds, [A])
  assert.deepEqual(held?.outstanding, {
    at: '2026-11-01T11:00:00.000Z', items: ['claude-opus-5.5 12: its audit window is still open'], models: ['claude-opus-5.5'],
  })
  assert.match(unsentEpochRunsMessage(held!), /Its last submit \(2026-11-01T11:00:00.000Z\) did not send: claude-opus-5.5 12: its audit window is still open\./)

  // The window closes and the next submit sends everything: nothing is outstanding.
  await recordSubmitOutcome(dir, '7', [A], [])
  assert.equal(await unsentEpochRuns(dir, '7'), null)

  // A later run whose model fails to send names the model, and the earlier run stays covered.
  await writeRun(dir, '7', B, '2026-11-01T20:00:00.000Z')
  await recordSubmitOutcome(dir, '7', [A, B], [{ model: 'gemini-4-argon', detail: 'gemini-4-argon: failed (execution reverted)' }])
  const failed = await unsentEpochRuns(dir, '7')
  assert.deepEqual(failed?.runIds, [B])
  assert.deepEqual(failed?.outstanding?.items, ['gemini-4-argon: failed (execution reverted)'])
}))

test('the summary for an alert names models and counts, and quotes none of the record\'s own text', () => {
  const summary = (outstanding: Parameters<typeof unsentEpochRunsSummary>[0]['outstanding']) => unsentEpochRunsSummary({ epoch: '7', runIds: [A, B], lastCompletedAt: null, outstanding })
  const items = ['model-a SELLER: x', 'model-a SELLER: x', 'model-b SELLER: x']
  assert.equal(summary(null), '2 run(s) were never submitted in full')
  assert.equal(summary({ at: '', items, models: ['model-a', 'model-b'] }), '3 item(s) of model-a, model-b not sent')
  assert.equal(summary({ at: '', items }), '3 item(s) not sent', 'a record of an earlier CLI')
})
