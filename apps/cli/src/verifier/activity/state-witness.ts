import { getAddress, type AbstractSigner } from 'ethers'
import {
  ACTIVITY_STATE_RULE,
  type ActivityStateRule,
  type ActivityVerdict,
  type UsagePointsAccruedEvent,
} from '@antseed/node/payments'

/**
 * Builds and submits the buyer witness of a state audit (`AntseedActivityStateAudits`).
 *
 * The contract takes buyers in strictly ascending address order across all chunks, each with its
 * epoch points at the audited agent (> 0), and per buyer the other agents it spends at, strictly
 * ascending and never the audited agent. Each chunk is simulated (`eth_call`) before it is sent, so a
 * witness the contract would reject costs no gas.
 */

export const DEFAULT_WITNESS_CHUNK_SIZE = 40

export interface WitnessBuyer {
  buyer: string
  /** Other agents the buyer spends at, ascending, without the audited agent. Empty unless the stager is a witness operator (captive base). */
  otherGoodAgents: bigint[]
}

export interface StateWitness {
  rule: ActivityStateRule
  epoch: bigint
  agentId: bigint
  buyers: WitnessBuyer[]
  chunks: WitnessBuyer[][]
}

function compareAddresses(left: string, right: string): number {
  const a = BigInt(left)
  const b = BigInt(right)
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * The witness of one audit from the epoch's `UsagePointsAccrued` logs: every buyer that accrued points
 * at the agent in the epoch, ascending.
 *
 * `otherAgentLogs` are logs of the same buyers at any epoch (the caller's scan); the agents they name
 * become `otherGoodAgents`. The contract checks each agent's standing and the buyer's lifetime split
 * itself, so listing an agent that does not count only costs gas. For a captive-base audit staged by
 * someone who is not a witness operator, pass `operatorMode: false`: the lists stay empty (the contract
 * rejects them) and only buyers provably captive from on-chain totals count as captive.
 */
export function buildStateWitness(input: {
  rule: ActivityStateRule
  epoch: number | bigint
  agentId: number | bigint
  epochLogs: readonly Pick<UsagePointsAccruedEvent, 'epoch' | 'buyer' | 'agentId' | 'buyerPoints'>[]
  otherAgentLogs?: readonly Pick<UsagePointsAccruedEvent, 'buyer' | 'agentId'>[]
  operatorMode: boolean
  chunkSize?: number
}): StateWitness {
  if (input.rule !== ACTIVITY_STATE_RULE.CAPTIVE_BASE && input.rule !== ACTIVITY_STATE_RULE.ESTABLISHED_BUYERS) {
    throw new Error(`No witness for state rule ${input.rule}`)
  }
  const epoch = BigInt(input.epoch)
  const agentId = BigInt(input.agentId)
  const chunkSize = input.chunkSize ?? DEFAULT_WITNESS_CHUNK_SIZE
  if (!Number.isInteger(chunkSize) || chunkSize < 1) throw new Error('chunk size must be a positive integer')

  const points = new Map<string, bigint>()
  for (const log of input.epochLogs) {
    if (log.epoch !== epoch || log.agentId !== agentId) continue
    const buyer = getAddress(log.buyer)
    points.set(buyer, (points.get(buyer) ?? 0n) + log.buyerPoints)
  }
  const withLists = input.rule === ACTIVITY_STATE_RULE.ESTABLISHED_BUYERS || input.operatorMode
  const others = new Map<string, Set<bigint>>()
  if (withLists) {
    for (const log of input.otherAgentLogs ?? []) {
      if (log.agentId === agentId || log.agentId === 0n) continue
      const buyer = getAddress(log.buyer)
      if (!points.has(buyer)) continue
      let set = others.get(buyer)
      if (!set) others.set(buyer, set = new Set())
      set.add(log.agentId)
    }
  }
  const buyers = [...points.entries()]
    // A buyer with no epoch points at the agent reverts the chunk (`BuyerNotActive`).
    .filter(([, value]) => value > 0n)
    .map(([buyer]) => buyer)
    .sort(compareAddresses)
    .map((buyer) => ({
      buyer,
      otherGoodAgents: [...(others.get(buyer) ?? [])].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    }))
  const chunks: WitnessBuyer[][] = []
  for (let offset = 0; offset < buyers.length; offset += chunkSize) chunks.push(buyers.slice(offset, offset + chunkSize))
  return { rule: input.rule, epoch, agentId, buyers, chunks }
}

/** What `submitStateWitness` needs of `ActivityAuditsClient`. */
export interface StateAuditWriter {
  stageStateAudit(signer: AbstractSigner, epoch: bigint, agentId: bigint, moduleIdx: number): Promise<{ txHash: string; subId: string }>
  simulateWitnessChunk(from: string, rule: ActivityStateRule, subId: string, buyers: readonly string[], otherGoodAgents: readonly (readonly bigint[])[]): Promise<void>
  addWitnessChunk(signer: AbstractSigner, rule: ActivityStateRule, subId: string, buyers: readonly string[], otherGoodAgents: readonly (readonly bigint[])[]): Promise<string>
  simulateFinalize(from: string, subId: string): Promise<{ verdict: ActivityVerdict; tier: number }>
  finalizeStateAudit(signer: AbstractSigner, subId: string): Promise<string>
}

export interface StateWitnessSubmission {
  subId: string
  transactions: string[]
  verdict: ActivityVerdict
  tier: number
}

/**
 * Stages the audit, sends every chunk (each simulated first) and finalizes it. A chunk that fails its
 * simulation stops the submission before it is sent; the staged audit then stays open and unfinalized.
 */
export async function submitStateWitness(input: {
  client: StateAuditWriter
  signer: AbstractSigner
  from: string
  witness: StateWitness
  moduleIdx: number
  onProgress?: (message: string) => void
}): Promise<StateWitnessSubmission> {
  const { client, signer, witness } = input
  if (witness.buyers.length === 0) throw new Error('The witness has no buyers: the agent accrued no buyer points in the epoch.')
  const staged = await client.stageStateAudit(signer, witness.epoch, witness.agentId, input.moduleIdx)
  input.onProgress?.(`Staged ${staged.subId} (${staged.txHash})`)
  const transactions = [staged.txHash]
  for (const [index, chunk] of witness.chunks.entries()) {
    const buyers = chunk.map((entry) => entry.buyer)
    const others = chunk.map((entry) => entry.otherGoodAgents)
    try {
      await client.simulateWitnessChunk(input.from, witness.rule, staged.subId, buyers, others)
    } catch (error) {
      throw new Error(`Witness chunk ${index + 1}/${witness.chunks.length} would revert, nothing more was sent: ${(error as Error).message}`)
    }
    transactions.push(await client.addWitnessChunk(signer, witness.rule, staged.subId, buyers, others))
    input.onProgress?.(`Chunk ${index + 1}/${witness.chunks.length}: ${chunk.length} buyer(s)`)
  }
  const outcome = await client.simulateFinalize(input.from, staged.subId)
  transactions.push(await client.finalizeStateAudit(signer, staged.subId))
  return { subId: staged.subId, transactions, verdict: outcome.verdict, tier: outcome.tier }
}
