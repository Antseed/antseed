import type { AbstractSigner } from 'ethers'
import {
  CAPTIVE_MAX_CHUNK_BUYERS, captiveFinalizedOf, type CaptiveRecord, type UsageAccountingClient, type VerificationV2Suite,
} from '@antseed/node/payments'
import { scanCaptiveEpoch, type CaptiveCandidate, type CaptiveReader } from '../captive/witness.js'
import { captiveWindow, dutyTurn, readDutyRoster } from './duty.js'
import { outcome, revertReason, type PublishOutcome } from './outcome.js'

/** Blocks per `eth_getLogs` window of the accrual scan. */
const LOG_WINDOW_BLOCKS = 10_000

/** The scan's reads from the usage-accounting and captive-audit contracts; logs from `fromBlock` on. */
export function captiveChainReader(input: { suite: VerificationV2Suite; usage: UsageAccountingClient; fromBlock: number }): CaptiveReader {
  const { suite, usage } = input
  return {
    async accruals(epoch) {
      const head = await suite.provider.getBlockNumber()
      const logs = []
      for (let from = input.fromBlock; from <= head; from += LOG_WINDOW_BLOCKS) {
        logs.push(...await usage.queryUsagePointsAccrued(from, Math.min(head, from + LOG_WINDOW_BLOCKS - 1), { epoch }))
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

export interface CaptiveAgentOutcome extends PublishOutcome {
  agentId: bigint
  candidate?: CaptiveCandidate
  record?: CaptiveRecord
  /** Transactions sent for this agent (stage, chunks and finalize count one each). */
  transactions: string[]
}

/** Why the chain already answers an agent's audit for the epoch, or null. */
async function alreadyAnswered(suite: VerificationV2Suite, epoch: bigint, agentId: bigint, paramsVersion: number): Promise<string | null> {
  const [record, cleared, clearedVersion] = await Promise.all([
    suite.captive.recordAt(epoch, agentId),
    suite.captive.recordCleared(epoch, agentId),
    suite.captive.clearedVersion(epoch, agentId),
  ])
  if (record.captiveHit && record.paramsVersion === paramsVersion) return `a captive hit for epoch ${epoch} is already recorded (tier ${record.tier})`
  if (cleared || (clearedVersion !== 0 && clearedVersion === paramsVersion)) return `the owner cleared agent ${agentId}'s record for epoch ${epoch}`
  return null
}

/**
 * Captive-base audits of the finished `epoch`, when it is this auditor's duty (`duty.ts`). Each agent whose witness
 * the contract would accept is sent: in one `audit()` up to 64 buyers, else `stageAudit`, chunks of 64 and
 * `finalizeAudit`, each step simulated first. An agent already recorded under the current parameters, or cleared by
 * the owner, is skipped, read before building and again right before sending. After a new hit, later epochs that are
 * not claimable yet are re-evaluated, so the tier ladder counts it.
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
    if (!input.force && await suite.registry.claimableAt(epoch)) {
      return { duty: outcome('skipped', `epoch ${epoch} is claimable: a hit would no longer cut its claims`), agents: [] }
    }
  }
  const fromBlock = await epochFirstBlock(suite, epoch, input.usageDeployBlock ?? 0)
  const reader = captiveChainReader({ suite, usage: input.usage, fromBlock })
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
      results.push({ agentId, candidate, transactions: [], ...outcome('skipped', `dry run: would send (${candidate.reason}, ${candidate.buyers.length} buyers)`) })
      continue
    }
    results.push(await sendCaptiveAudit({ suite, signer: input.signer, self, candidate, paramsVersion }))
  }
  // A new hit may move the tier of later epochs still open: re-evaluate them.
  if (!input.dryRun && results.some((result) => result.status === 'sent')) {
    for (const later of laterEpochs(epoch, current)) {
      for (const result of results.filter((entry) => entry.status === 'sent')) {
        await reevaluateIfMoved(suite, input.signer, self, later, result.agentId).catch(() => undefined)
      }
    }
  }
  return { duty: outcome('sent', `${results.filter((r) => r.status === 'sent').length} agent(s) audited for epoch ${epoch}`), agents: results }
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
      ...outcome('sent', `audit(): ${buyers.length} buyers, ${candidate.reason}${finalized ? `, tier ${finalized.record.tier}` : ''}`, sent.hash),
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
    ...outcome('sent', `stageAudit + ${Math.ceil(buyers.length / CAPTIVE_MAX_CHUNK_BUYERS)} chunks + finalizeAudit: ${buyers.length} buyers, ${candidate.reason}${event ? `, tier ${event.record.tier}` : ''}`, finalized.hash),
  }
}
