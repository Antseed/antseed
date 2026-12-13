import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { writeVerifierRunManifest, type VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import { v2SubmissionSources } from './submit-v2.js'

function manifest(runId: string, epoch: string, overrides: Partial<VerifierRunManifestV1> = {}): VerifierRunManifestV1 {
  return {
    version: 1,
    kind: 'antseed-verifier-run-manifest',
    runId,
    state: 'completed',
    epoch,
    epochSource: 'onchain',
    epochStartedAt: '2026-01-01T00:00:00.000Z',
    epochEndsAt: '2026-01-02T00:00:00.000Z',
    startedAt: '2026-01-01T01:00:00.000Z',
    completedAt: `2026-01-01T0${runId.length % 9}:30:00.000Z`,
    summaryPath: `/runs/${runId}.summary.json`,
    modelOrder: [],
    models: [],
    failureCount: 0,
    ...overrides,
  }
}

test('submit --run-id on V2 reads that run alone, never the other runs of the epoch or the last one', async (t) => {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'antseed-submit-v2-'))
  t.after(() => rm(evidenceDir, { recursive: true, force: true }))
  for (const entry of [
    manifest('run-a', '7'), manifest('run-bb', '7'), manifest('run-ccc', '6'), manifest('run-old', '3'),
    manifest('run-live', '7', { state: 'running' }), manifest('run-day', '7', { epochSource: 'utc-day' }),
  ]) await writeVerifierRunManifest(evidenceDir, entry)
  const sources = (runId: string | undefined, previousWindowOpen: boolean) => v2SubmissionSources({
    evidenceDir, epoch: 7n, previousWindowOpen, testTiming: null, ...(runId ? { runId } : {}),
  })

  // Without --run-id the current epoch's completed runs merge, and the last epoch's while its billing window is open.
  const all = await sources(undefined, true)
  assert.deepEqual(all.map((source) => [source.epoch, source.kbf]), [[7n, true], [6n, false]])
  assert.ok(all[0]!.runIds.includes('run-a') && all[0]!.runIds.includes('run-bb'))

  // With --run-id, that run only: KBF and billing for a current run, billing only for the last epoch's in its window.
  const one = await sources('run-a', true)
  assert.equal(one.length, 1)
  assert.deepEqual([one[0]!.epoch, one[0]!.kbf, one[0]!.runIds, one[0]!.manifest.runId], [7n, true, ['run-a'], 'run-a'])
  const previous = await sources('run-ccc', true)
  assert.deepEqual(previous.map((source) => [source.epoch, source.kbf, source.runIds]), [[6n, false, ['run-ccc']]])

  // A run that is missing, of another epoch, of the last epoch once its window closed, unfinished or off the on-chain
  // clock is an error: nothing else is picked instead.
  await assert.rejects(sources('run-missing', true), /verifier run manifest not found/)
  await assert.rejects(sources('run-old', true), /run run-old belongs to epoch 3; the current on-chain epoch is 7/)
  await assert.rejects(sources('run-ccc', false), /run run-ccc belongs to epoch 6/)
  await assert.rejects(sources('run-live', true), /has not completed yet/)
  await assert.rejects(sources('run-day', true), /utc-day epoch fallback/)
})
