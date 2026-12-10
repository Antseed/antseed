import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ACTIVITY_VERDICT } from '@antseed/node/payments'
import type { CanaryOutcome } from './canary-runner.js'

/**
 * Canary outcomes waiting for `verifier activity submit`, one file per epoch, seller (agent) and
 * module under `<dataDir>/verifier/activity/<epoch>/`. A BAD keeps its transcript next to it: the
 * evidence hash is the keccak256 of those exact bytes.
 */
export interface PendingObservation {
  version: 1
  epoch: string
  agentId: string
  moduleIdx: number
  peerId: string
  service: string
  serviceId: string
  verdict: 'GOOD' | 'BAD'
  /** GOOD: `abi.encode(channelId, buyerSignature)`. */
  probeProof?: string
  channelId?: string
  /** BAD: keccak256 of the transcript file's bytes. */
  evidenceHash?: string
  transcriptFile?: string
  reason?: string
  observedAt: string
  /** Set once submitted. */
  submittedTx?: string
  evidenceUri?: string
}

export function activityEpochDir(dataDir: string, epoch: bigint): string {
  return join(dataDir, 'verifier', 'activity', epoch.toString())
}

function observationFile(agentId: string, moduleIdx: number): string {
  return `observation-${agentId}-${moduleIdx}.json`
}

/** Writes a conclusive outcome; returns the file path, or null for an inconclusive one (nothing to report). */
export async function savePendingObservation(input: {
  dataDir: string
  epoch: bigint
  moduleIdx: number
  peerId: string
  outcome: CanaryOutcome
  now?: () => Date
}): Promise<string | null> {
  const { outcome } = input
  if (outcome.verdict === 'inconclusive') return null
  const dir = activityEpochDir(input.dataDir, input.epoch)
  await mkdir(dir, { recursive: true })
  const agentId = outcome.transcript.agentId
  const base: PendingObservation = {
    version: 1,
    epoch: input.epoch.toString(),
    agentId,
    moduleIdx: input.moduleIdx,
    peerId: input.peerId,
    service: outcome.transcript.service,
    serviceId: outcome.transcript.serviceId,
    verdict: outcome.verdict === ACTIVITY_VERDICT.GOOD ? 'GOOD' : 'BAD',
    observedAt: (input.now?.() ?? new Date()).toISOString(),
  }
  let record: PendingObservation
  if (outcome.verdict === ACTIVITY_VERDICT.GOOD) {
    record = { ...base, probeProof: outcome.probeProof, channelId: outcome.channelId }
  } else {
    const transcriptFile = `transcript-${agentId}-${input.moduleIdx}.json`
    await writeFile(join(dir, transcriptFile), outcome.evidence.bytes)
    record = { ...base, evidenceHash: outcome.evidence.hash, transcriptFile, reason: outcome.reason }
  }
  const path = join(dir, observationFile(agentId, input.moduleIdx))
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`)
  return path
}

export async function listPendingObservations(dataDir: string, epoch: bigint): Promise<Array<{ path: string; record: PendingObservation }>> {
  const dir = activityEpochDir(dataDir, epoch)
  const names = await readdir(dir).catch(() => [] as string[])
  const entries: Array<{ path: string; record: PendingObservation }> = []
  for (const name of names.filter((entry) => entry.startsWith('observation-') && entry.endsWith('.json')).sort()) {
    const path = join(dir, name)
    entries.push({ path, record: JSON.parse(await readFile(path, 'utf8')) as PendingObservation })
  }
  return entries
}

export async function markSubmitted(path: string, record: PendingObservation, txHash: string, evidenceUri?: string): Promise<void> {
  const updated: PendingObservation = { ...record, submittedTx: txHash, ...(evidenceUri ? { evidenceUri } : {}) }
  await writeFile(path, `${JSON.stringify(updated, null, 2)}\n`)
}
