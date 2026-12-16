import { getAddress } from 'ethers'
import { CAPTIVE_MAX_BAD_AGENTS, type CaptiveParams, type UsagePointsAccruedEvent } from '@antseed/node/payments'

/**
 * The witness of a captive-base audit (`AntseedCaptiveBaseAudits`), built from on-chain data alone.
 *
 * The `UsagePointsAccrued` logs of the epoch (filtered by its indexed `epoch` topic) are only the index of who bought
 * from whom. Every number the proof rests on is read again from `AntseedUsageAccounting`'s frozen per-epoch views, and
 * each buyer is scored by a pure mirror of the contract's `_scoreBuyer`: its points outside the audited agent, less its
 * points at every other agent that is not an established seller that epoch (`isEstablishedSeller`, read from the
 * contract, never re-derived), must stay strictly below `minExternalBps` of its epoch total.
 *
 * Only buyers that score captive are witnessed: leaving a buyer out can only lower the proven share, since the
 * contract divides by `max(witnessed, agentEpochPoints)`. When a captive buyer has more than `MAX_BAD_AGENTS`
 * unestablished other agents, we keep only as many (largest points first) as needed to cross `minExternalBps`, and
 * split any buyer still above `MAX_BAD_AGENTS` into ordered continuation entries matching `AntseedStateAuditBase`.
 */

export const BPS = 10_000n

/** What the scan reads; the CLI gives the usage-accounting and captive-audit clients, the tests a table. */
export interface CaptiveReader {
  /** The epoch's `UsagePointsAccrued` logs. */
  accruals(epoch: bigint): Promise<readonly Pick<UsagePointsAccruedEvent, 'buyer' | 'agentId'>[]>
  agentPoints(epoch: bigint, agentId: bigint): Promise<bigint>
  buyerPoints(epoch: bigint, buyer: string): Promise<bigint>
  buyerAgentPoints(epoch: bigint, buyer: string, agentId: bigint): Promise<bigint>
  isEstablished(epoch: bigint, agentId: bigint): Promise<boolean>
}

export interface WitnessBuyer {
  buyer: string
  /** Its points at the audited agent. */
  atAgent: bigint
  /** Its points in the epoch. */
  total: bigint
  /** The other agents it spent at that are not established sellers, ascending. */
  badAgents: bigint[]
  captive: boolean
  /** Why a captive-looking buyer is left out, when it is. */
  leftOut?: string
}

export type CaptiveDecision = 'send' | 'below-min-points' | 'no-captive-buyers' | 'below-min-share' | 'above-max-non-captive'

export interface CaptiveCandidate {
  epoch: bigint
  agentId: bigint
  agentPoints: bigint
  /** The witness entries: buyers non-decreasing by address, repeating a buyer for continuation slices above `MAX_BAD_AGENTS`. */
  buyers: string[]
  badAgents: bigint[][]
  witnessedPoints: bigint
  captivePoints: bigint
  shareBps: bigint
  decision: CaptiveDecision
  reason: string
  scored: WitnessBuyer[]
}

/** `Math.mulDiv(maxGoodOutside, BPS, total) < minExternalBps`, as `_scoreBuyer` decides it. */
export function scoreCaptiveBuyer(input: { total: bigint; atAgent: bigint; badOutside: bigint; minExternalBps: bigint }): boolean {
  const { total, atAgent, badOutside, minExternalBps } = input
  if (total === 0n || atAgent > total) return false
  const outside = total - atAgent
  const maxGoodOutside = badOutside >= outside ? 0n : outside - badOutside
  return (maxGoodOutside * BPS) / total < minExternalBps
}

/** The share and the contract's two finalize checks, as `_finalizeAudit` applies them. */
export function captiveShare(input: { agentPoints: bigint; witnessedPoints: bigint; matchedPoints: bigint; params: Pick<CaptiveParams, 'minCaptiveShareBps' | 'maxNonCaptivePoints'> }): { shareBps: bigint; decision: CaptiveDecision; reason: string } {
  const denom = input.witnessedPoints > input.agentPoints ? input.witnessedPoints : input.agentPoints
  const captive = input.matchedPoints > denom ? denom : input.matchedPoints
  const shareBps = denom === 0n ? 0n : (captive * BPS) / denom
  if (shareBps < BigInt(input.params.minCaptiveShareBps)) {
    return { shareBps, decision: 'below-min-share', reason: `captive share ${shareBps} bps is below ${input.params.minCaptiveShareBps}` }
  }
  if (input.params.maxNonCaptivePoints > 0n && denom - captive >= input.params.maxNonCaptivePoints) {
    return { shareBps, decision: 'above-max-non-captive', reason: `non-captive points ${denom - captive} reach the cap ${input.params.maxNonCaptivePoints}` }
  }
  return { shareBps, decision: 'send', reason: `captive share ${shareBps} bps` }
}

const byAddress = (a: string, b: string) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)
const byAgentId = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * When a captive buyer has more than `CAPTIVE_MAX_BAD_AGENTS` unestablished other agents, keep only the fewest
 * (largest points first, then ascending by agent id) needed to cross `minExternalBps`.
 */
function selectBadAgents(input: {
  total: bigint
  atAgent: bigint
  minExternalBps: bigint
  candidates: ReadonlyArray<{ agentId: bigint; points: bigint }>
}): bigint[] {
  const { total, atAgent, minExternalBps, candidates } = input
  if (candidates.length <= CAPTIVE_MAX_BAD_AGENTS) return candidates.map((entry) => entry.agentId)
  if (scoreCaptiveBuyer({ total, atAgent, badOutside: 0n, minExternalBps })) return []
  const byPointsDesc = candidates
    .filter((entry) => entry.points > 0n)
    .sort((a, b) => (a.points > b.points ? -1 : a.points < b.points ? 1 : byAgentId(a.agentId, b.agentId)))
  let badOutside = 0n
  const picked: bigint[] = []
  for (const entry of byPointsDesc) {
    badOutside += entry.points
    picked.push(entry.agentId)
    if (scoreCaptiveBuyer({ total, atAgent, badOutside, minExternalBps })) break
  }
  return picked.sort(byAgentId)
}

/**
 * Every agent with at least `minEpochPoints` in `epoch`, scored: the witness to send and whether the contract would
 * accept it. `agents` limits the scan to those agents.
 */
export async function scanCaptiveEpoch(input: {
  reader: CaptiveReader
  epoch: bigint
  params: Pick<CaptiveParams, 'minEpochPoints' | 'minExternalBps' | 'minCaptiveShareBps' | 'maxNonCaptivePoints'>
  agents?: readonly bigint[]
}): Promise<CaptiveCandidate[]> {
  const { reader, epoch, params } = input
  const logs = await input.reader.accruals(epoch)
  // Who bought from whom this epoch: per agent its buyers, per buyer every agent it accrued at.
  const buyersOf = new Map<bigint, Set<string>>()
  const agentsOf = new Map<string, Set<bigint>>()
  for (const log of logs) {
    const buyer = getAddress(log.buyer)
    const agent = BigInt(log.agentId)
    if (agent === 0n) continue
    if (!buyersOf.has(agent)) buyersOf.set(agent, new Set())
    buyersOf.get(agent)!.add(buyer)
    if (!agentsOf.has(buyer)) agentsOf.set(buyer, new Set())
    agentsOf.get(buyer)!.add(agent)
  }
  const wanted = input.agents ? new Set(input.agents.map(BigInt)) : null
  const established = new Map<bigint, Promise<boolean>>()
  const isEstablished = (agent: bigint) => {
    if (!established.has(agent)) established.set(agent, reader.isEstablished(epoch, agent))
    return established.get(agent)!
  }
  const candidates: CaptiveCandidate[] = []
  for (const [agentId, buyers] of [...buyersOf].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (wanted && !wanted.has(agentId)) continue
    const agentPoints = await reader.agentPoints(epoch, agentId)
    const base = { epoch, agentId, agentPoints, buyers: [] as string[], badAgents: [] as bigint[][], witnessedPoints: 0n, captivePoints: 0n, shareBps: 0n, scored: [] as WitnessBuyer[] }
    if (agentPoints === 0n || agentPoints < params.minEpochPoints) {
      candidates.push({ ...base, decision: 'below-min-points', reason: `${agentPoints} epoch points, below the ${params.minEpochPoints} an audit needs` })
      continue
    }
    const scored: WitnessBuyer[] = []
    const minExternalBps = BigInt(params.minExternalBps)
    for (const buyer of [...buyers].sort(byAddress)) {
      const [atAgent, total] = await Promise.all([reader.buyerAgentPoints(epoch, buyer, agentId), reader.buyerPoints(epoch, buyer)])
      if (atAgent === 0n) continue
      const others = [...(agentsOf.get(buyer) ?? [])].filter((other) => other !== agentId).sort(byAgentId)
      const unestablished: bigint[] = []
      for (const other of others) if (!await isEstablished(other)) unestablished.push(other)
      const badPoints = await Promise.all(unestablished.map((other) => reader.buyerAgentPoints(epoch, buyer, other)))
      const badOutside = badPoints.reduce((sum, points) => sum + points, 0n)
      const captive = scoreCaptiveBuyer({ total, atAgent, badOutside, minExternalBps })
      const badAgents = captive
        ? selectBadAgents({
            total,
            atAgent,
            minExternalBps,
            candidates: unestablished.map((other, idx) => ({ agentId: other, points: badPoints[idx]! })),
          })
        : unestablished
      scored.push({ buyer, atAgent, total, badAgents, captive })
    }
    const witness = scored.filter((entry) => entry.captive)
    const witnessedPoints = witness.reduce((sum, entry) => sum + entry.atAgent, 0n)
    if (witness.length === 0) {
      candidates.push({ ...base, scored, decision: 'no-captive-buyers', reason: 'no buyer scores captive' })
      continue
    }
    const witnessBuyers: string[] = []
    const witnessBadAgents: bigint[][] = []
    for (const entry of witness) {
      if (entry.badAgents.length <= CAPTIVE_MAX_BAD_AGENTS) {
        witnessBuyers.push(entry.buyer)
        witnessBadAgents.push(entry.badAgents)
        continue
      }
      for (let i = 0; i < entry.badAgents.length; i += CAPTIVE_MAX_BAD_AGENTS) {
        witnessBuyers.push(entry.buyer)
        witnessBadAgents.push(entry.badAgents.slice(i, i + CAPTIVE_MAX_BAD_AGENTS))
      }
    }
    const share = captiveShare({ agentPoints, witnessedPoints, matchedPoints: witnessedPoints, params })
    candidates.push({
      ...base,
      buyers: witnessBuyers,
      badAgents: witnessBadAgents,
      witnessedPoints,
      captivePoints: witnessedPoints,
      shareBps: share.shareBps,
      decision: share.decision,
      reason: share.reason,
      scored,
    })
  }
  return candidates
}
