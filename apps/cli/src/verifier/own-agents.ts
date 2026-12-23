import { getAddress } from 'ethers'
import { contractRevert, type VerificationV2Suite } from '@antseed/node/payments'

/** Who runs a seller agent: its owner, and the owner's payout address at the epoch (the owner itself unless one is set). */
export interface AgentOperator {
  owner: string
  payout: string
}

type OwnerSuite = Pick<VerificationV2Suite, 'agentOwners' | 'auditorRegistry'>

/**
 * Each agent's operator at `epoch`. An agent the identity registry does not know (`ownerOf` reverts) is left out: the
 * contract skips it itself. Any other failed read throws: the agent could be the auditor's own.
 */
export async function agentOperators(suite: OwnerSuite, epoch: bigint, agentIds: readonly bigint[]): Promise<Map<bigint, AgentOperator>> {
  const ids = [...new Set(agentIds)]
  // The identity registry is read once for the batch; an owner that cannot be read is an Error here.
  const owners = (await suite.agentOwners(ids)).map((owner, index) => {
    if (typeof owner === 'string') return getAddress(owner)
    if (contractRevert(owner)) return null
    throw new Error(`could not read who owns agent ${ids[index]}: ${owner.message}`)
  })
  const payouts = new Map(await Promise.all([...new Set(owners)].flatMap((owner) => (
    owner === null ? [] : [suite.auditorRegistry.payoutOfAt(owner, epoch).then((payout) => [owner, getAddress(payout)] as const)]
  ))))
  return new Map(ids.flatMap((agentId, index) => {
    const owner = owners[index]
    return owner ? [[agentId, { owner, payout: payouts.get(owner)! }] as const] : []
  }))
}

/**
 * Whether the contract takes the agent as the auditor's own (`_isOwnAgent`) and leaves its result out: its owner is the
 * auditor's key, its payout address, or another address with that payout address at the epoch.
 */
export function isOwnAgent(agent: AgentOperator | undefined, auditor: string, payout: string): boolean {
  if (!agent) return false
  const reporter = getAddress(payout)
  return agent.owner === getAddress(auditor) || agent.owner === reporter || agent.payout === reporter
}

/** Those of `agentIds` that are the auditor's own at `epoch`. */
export async function ownAgents(suite: OwnerSuite, epoch: bigint, agentIds: readonly bigint[], auditor: string, payout: string): Promise<Set<bigint>> {
  const operators = await agentOperators(suite, epoch, agentIds)
  return new Set([...operators].flatMap(([agentId, operator]) => (isOwnAgent(operator, auditor, payout) ? [agentId] : [])))
}
