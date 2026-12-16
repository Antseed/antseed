import type { AbstractSigner } from 'ethers'
import {
  CAPTIVE_MAX_CHUNK_BUYERS, captiveFinalizedOf, type CaptiveRecord, type UsageAccountingClient, type VerificationV2Suite,
} from '@antseed/node/payments'
import { scanCaptiveEpoch, type CaptiveCandidate, type CaptiveReader } from '../captive/witness.js'
import { captiveWindow, dutyTurn, readDutyRoster } from './duty.js'
import { outcome, revertReason, type PublishOutcome } from './outcome.js'

/** Blocks per `eth_getLogs` window of the accrual scan, unless the caller passes its own. */
export const CAPTIVE_LOG_WINDOW_BLOCKS = 10_000

/**
 * The scan's reads from the usage-accounting and captive-audit contracts: accrual logs in `[fromBlock, toBlock]` (the
 * epoch's blocks), each epoch's read once per reader.
 */
export function captiveChainReader(input: {
  suite: VerificationV2Suite
  usage: UsageAccountingClient
  fromBlock: number
  /** The epoch's last block (`epochLastBlock`); the head when unset. */
  toBlock?: number
  chunkBlocks?: number
}): CaptiveReader {
  const { suite, usage } = input
  const window = input.chunkBlocks ?? CAPTIVE_LOG_WINDOW_BLOCKS
  const read = new Map<bigint, ReturnType<CaptiveReader['accruals']>>()
  return {
    accruals(epoch) {
      let logs = read.get(epoch)
      if (!logs) {
        logs = (async () => {
          const last = input.toBlock ?? await suite.provider.getBlockNumber()
          if (input.fromBlock > last) return []
          return usage.queryUsagePointsAccrued(input.fromBlock, last, { epoch }, { chunkBlocks: window })
        })()
        read.set(epoch, logs)
        logs.catch(() => read.delete(epoch))
      }
      return logs
    },
    agentPoints: async (epoch, agentId) => (await usage.agentEpochUsage(Number(epoch), Number(agentId))).points,
    buyerPoints: async (epoch, buyer) => (await usage.buyerEpochUsage(Number(epoch), buyer)).points,
    buyerAgentPoints: async (epoch, buyer, agentId) => (await usage.buyerAgentEpochUsage(epoch, buyer, agentId)).points,
    isEstablished: (epoch, agentId) => suite.captive.isEstablishedSeller(epoch, agentId),
  }
}

/** The first block to read an epoch's accruals from: its recorded boundary, else the first block at its start. */
export async function epochFirstBlock(suite: VerificationV2Suite, epoch: bigint, floor = 0): Promise<number> {
  const recorded = await suite.boundaries.epochStartBlock(epoch)
  if (recorded > 0n) return Number(recorded)
  const first = await suite.boundaries.firstBlockAtOrAfter(await suite.registry.epochStartTime(epoch), floor)
  return first === null ? floor : Number(first)
}

/**
 * The last block to read an epoch's accruals to: the block before the next epoch's recorded boundary, else the block
 * before the first block at the next epoch's start; the head while that block does not exist yet.
 */
export async function epochLastBlock(suite: VerificationV2Suite, epoch: bigint, floor = 0): Promise<number | undefined> {
  const recorded = await suite.boundaries.epochStartBlock(epoch + 1n)
  if (recorded > 0n) return Number(recorded) - 1
  const next = await suite.boundaries.firstBlockAtOrAfter(await suite.registry.epochStartTime(epoch + 1n), floor)
  return next === null ? undefined : Math.max(floor, Number(next) - 1)
}

export interface CaptiveAgentOutcome extends PublishOutcome {
  agentId: bigint
  candidate?: CaptiveCandidate
  record?: CaptiveRecord
  /** Transactions sent for this agent (stage, chunks and finalize count one each). */
  transactions: string[]
}

/**
 * Why the chain already answers an agent's audit for the epoch, or null, as the contract decides: a new audit is
 * refused while the owner's clear holds for the current parameters (`clearedVersion`), and records nothing over a hit
 * under the same parameters, or over any hit once the epoch is claimable (a final epoch never moves).
 */
async function alreadyAnswered(suite: VerificationV2Suite, epoch: bigint, agentId: bigint, paramsVersion: number): Promise<string | null> {
  const [record, clearedVersion] = await Promise.all([suite.captive.recordAt(epoch, agentId), suite.captive.clearedVersion(epoch, agentId)])
  if (clearedVersion === paramsVersion) return `the owner cleared agent ${agentId}'s record for epoch ${epoch} under the current parameters`
  if (record.captiveHit && record.paramsVersion === paramsVersion) return `a captive hit for epoch ${epoch} is already recorded (tier ${record.tier})`
  if (record.captiveHit && await suite.registry.claimableAt(epoch)) return `epoch ${epoch} is final and already has a captive hit (tier ${record.tier})`
  return null
}

/**
 * Captive-base audits of the finished `epoch`, when it is this auditor's duty (`duty.ts`). Each agent whose witness
 * the contract would accept is sent: in one `audit()` up to 64 witness entries, else `stageAudit`, chunks of 64 entries and
 * `finalizeAudit`, each step simulated first. An agent already recorded under the current parameters, or cleared by
 * the owner, is skipped, read before building and again right before sending. After a new hit, later epochs that are
 * not claimable yet are re-evaluated, so the tier ladder counts it.
 *
 * The contract takes a hit for any epoch within its `windowEpochs`: it sets the live cap and counts on the tier ladder.
 * Before the epoch is claimable its record can still be re-evaluated; after, it is final. So a claimable epoch is
 * audited too (with the registry's default clocks every finished epoch is claimable at once), and the outcome says which.
 */
export async function runCaptiveAudits(input: {
  suite: VerificationV2Suite
  usage: UsageAccountingClient
  signer: AbstractSigner
  epoch: bigint
  now: number
  /** First block to read accruals from when the epoch's boundary is not recorded. */
  usageDeployBlock?: number
  agents?: readonly bigint[]
  force?: boolean
  /** Scan only: decide, send nothing. */
  dryRun?: boolean
  /** Blocks per accrual log request (`verifier.logQueryChunkBlocks`). */
  chunkBlocks?: number
}): Promise<{ duty: PublishOutcome; agents: CaptiveAgentOutcome[] }> {
  const { suite, epoch } = input
  const self = await input.signer.getAddress()
  const [current, params, paramsVersion] = await Promise.all([suite.registry.currentEpoch(), suite.captive.params(), suite.captive.paramsVersion()])
  if (epoch >= current) return { duty: outcome('skipped', `epoch ${epoch} is not finished`), agents: [] }
  if (current - epoch > BigInt(params.windowEpochs)) return { duty: outcome('skipped', `epoch ${epoch} is older than the ${params.windowEpochs}-epoch audit window`), agents: [] }
  if (!input.dryRun) {
    const [window, { roster, active }] = await Promise.all([captiveWindow(suite, epoch), readDutyRoster(suite, current)])
    const turn = dutyTurn({ epoch: current, roster, self, window, now: input.now, active, force: input.force === true })
    if (!turn.onDuty) return { duty: outcome('not-on-duty', turn.reason), agents: [] }
  }
  const claimable = await suite.registry.claimableAt(epoch)
  const effect = claimable
    ? `post-claimable: a hit sets the live cap and the tier ladder, and epoch ${epoch}'s record is final`
    : `before claimable: a hit sets the live cap and the tier ladder, and a later hit can still re-evaluate it`
  const fromBlock = await epochFirstBlock(suite, epoch, input.usageDeployBlock ?? 0)
  const toBlock = await epochLastBlock(suite, epoch, fromBlock)
  const reader = captiveChainReader({ suite, usage: input.usage, fromBlock, ...(toBlock !== undefined ? { toBlock } : {}), ...(input.chunkBlocks ? { chunkBlocks: input.chunkBlocks } : {}) })
  const candidates = await scanCaptiveEpoch({ reader, epoch, params, ...(input.agents ? { agents: input.agents } : {}) })
  const results: CaptiveAgentOutcome[] = []
  for (const candidate of candidates) {
    const agentId = candidate.agentId
    const answered = await alreadyAnswered(suite, epoch, agentId, paramsVersion)
    if (answered) {
      results.push({ agentId, candidate, transactions: [], ...outcome('already', answered) })
      continue
    }
    if (candidate.decision !== 'send') {
      results.push({ agentId, candidate, transactions: [], ...outcome('skipped', candidate.reason) })
      continue
    }
    if (input.dryRun) {
      results.push({ agentId, candidate, transactions: [], ...outcome('skipped', `dry run: would send (${candidate.reason}, ${witnessSummary(candidate.buyers)})`) })
      continue
    }
    results.push(await sendCaptiveAudit({ suite, signer: input.signer, self, candidate, paramsVersion }))
  }
  // A new hit may move the tier of later epochs still open: re-evaluate them.
  const notes: string[] = []
  const sent = results.filter((entry) => entry.status === 'sent')
  if (!input.dryRun && sent.length > 0) {
    for (const later of laterEpochs(epoch, current)) {
      for (const result of sent) {
        try {
          await reevaluateIfMoved(suite, input.signer, self, later, result.agentId)
        } catch (error) {
          notes.push(`re-evaluating agent ${result.agentId} in epoch ${later} failed: ${revertReason(error, (e) => suite.captive.errorName(e))}`)
        }
      }
    }
  }
  const tail = [effect, ...notes].join('; ')
  return {
    duty: sent.length > 0
      ? outcome('sent', `${sent.length} agent(s) audited for epoch ${epoch} (${tail})`)
      : outcome('skipped', `no agent sent for epoch ${epoch} (${tail})`),
    agents: results,
  }
}

function laterEpochs(epoch: bigint, current: bigint): bigint[] {
  const out: bigint[] = []
  for (let e = epoch + 1n; e < current; e += 1n) out.push(e)
  return out
}

async function reevaluateIfMoved(suite: VerificationV2Suite, signer: AbstractSigner, self: string, epoch: bigint, agentId: bigint): Promise<string | null> {
  const existing = await suite.captive.recordAt(epoch, agentId)
  if (!existing.captiveHit || await suite.registry.claimableAt(epoch)) return null
  const preview = await suite.captive.simulateReevaluate(self, epoch, agentId)
  if (!preview.recorded || preview.record.tier === existing.tier) return null
  return (await suite.captive.reevaluate(signer, epoch, agentId)).hash
}

function witnessSummary(buyers: readonly string[]): string {
  const unique = new Set(buyers).size
  return unique === buyers.length ? `${unique} buyers` : `${unique} buyers (${buyers.length} witness entries)`
}

async function sendCaptiveAudit(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  self: string
  candidate: CaptiveCandidate
  paramsVersion: number
}): Promise<CaptiveAgentOutcome> {
  const { suite, candidate, self } = input
  const { epoch, agentId, buyers, badAgents } = candidate
  const transactions: string[] = []
  const refuse = (step: string, error: unknown): CaptiveAgentOutcome => ({
    agentId, candidate, transactions,
    ...outcome('refused', `${step} would revert: ${revertReason(error, (e) => suite.captive.errorName(e))}`),
  })
  // The last read before sending.
  const answered = await alreadyAnswered(suite, epoch, agentId, input.paramsVersion)
  if (answered) return { agentId, candidate, transactions, ...outcome('already', answered) }
  if (buyers.length <= CAPTIVE_MAX_CHUNK_BUYERS) {
    try {
      await suite.captive.simulateAudit(self, epoch, agentId, buyers, badAgents)
    } catch (error) {
      return refuse('audit', error)
    }
    const sent = await suite.captive.audit(input.signer, epoch, agentId, buyers, badAgents)
    transactions.push(sent.hash)
    const finalized = captiveFinalizedOf(sent)
    return {
      agentId, candidate, transactions, ...(finalized ? { record: finalized.record } : {}),
      ...outcome('sent', `audit(): ${witnessSummary(buyers)}, ${candidate.reason}${finalized ? `, tier ${finalized.record.tier}` : ''}`, sent.hash),
    }
  }
  try {
    await suite.captive.simulate(self, 'stageAudit', epoch, agentId)
  } catch (error) {
    return refuse('stageAudit', error)
  }
  const staged = await suite.captive.stageAudit(input.signer, epoch, agentId)
  transactions.push(staged.hash)
  for (let start = 0; start < buyers.length; start += CAPTIVE_MAX_CHUNK_BUYERS) {
    const chunk = buyers.slice(start, start + CAPTIVE_MAX_CHUNK_BUYERS)
    const chunkBad = badAgents.slice(start, start + CAPTIVE_MAX_CHUNK_BUYERS)
    try {
      await suite.captive.simulateWitnessChunk(self, staged.subId, chunk, chunkBad)
    } catch (error) {
      // ConfigChanged and the like: the staged submission is dead; the next run rebuilds from the scan.
      return refuse('addWitnessChunk', error)
    }
    transactions.push((await suite.captive.addWitnessChunk(input.signer, staged.subId, chunk, chunkBad)).hash)
  }
  try {
    await suite.captive.simulateFinalize(self, staged.subId)
  } catch (error) {
    return refuse('finalizeAudit', error)
  }
  const finalized = await suite.captive.finalizeAudit(input.signer, staged.subId)
  transactions.push(finalized.hash)
  const event = captiveFinalizedOf(finalized)
  return {
    agentId, candidate, transactions, ...(event ? { record: event.record } : {}),
    ...outcome('sent', `stageAudit + ${Math.ceil(buyers.length / CAPTIVE_MAX_CHUNK_BUYERS)} chunks + finalizeAudit: ${witnessSummary(buyers)}, ${candidate.reason}${event ? `, tier ${event.record.tier}` : ''}`, finalized.hash),
  }
}
