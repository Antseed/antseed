import { ZeroHash, getAddress, type AbstractSigner } from 'ethers'
import { AUDITOR_ROLE, TEE_LEVEL, type TeeAuditMessage, type TeeLevelValue, type VerificationV2Suite } from '@antseed/node/payments'
import { isOwnAgent } from '../own-agents.js'
import { outcome, revertReason, type PublishOutcome } from './outcome.js'

/**
 * What `teeLevelFromVerify` of `@antseed/antseed-verifier` returns for one verify result (the level the claims
 * support and the approved image digest they name), and what it was observed for. The mapping lives in that package;
 * the CLI only publishes it.
 */
export interface TeeLevelVerdictLike {
  level: number
  imageDigest: string | null
  reason: string
  /**
   * The round could not judge the seller's TEE (unreachable, an HTTP error, no quote): nothing is reported. A NONE is
   * sent only when this is `false`, so a result without it never becomes a revocation vote.
   */
  inconclusive?: boolean
  /**
   * A NODE whose seller sent no provider or GPU evidence, or no provider quote to check its GPU evidence with: it has
   * none, or could not fetch it for this check. Required for a NODE while the owner's FULL_STACK is unexpired.
   */
  upstreamAbsent?: boolean
  /**
   * What the result was observed for: the agent, its owner (for a NONE, the owner its attestation was confirmed for),
   * and the epoch and the agent's round as read before the evidence was asked for. Each must match the target, so
   * evidence from before a clear or a revocation never counts after it.
   */
  agentId: string | number
  owner: string
  epoch: string | number
  round: string | number
}

/** What `eth_getCode` answers for a wallet: nothing, or an EIP-7702 delegation (`0xef0100` and the address it runs). */
const WALLET_CODE = /^0x(?:ef0100[0-9a-f]{40})?$/i

const BYTES32 = /^0x[0-9a-f]{64}$/

/**
 * Why the contract would refuse the auditor's report on `agentId` as its own (`SelfAudit`), or null: one of `owners`, the
 * agent's owner now and the one the report is bound to, is its operator's (`isOwnAgent`). A failed read throws.
 */
export async function ownAgentRefusal(
  suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint, agentId: bigint, owners: readonly string[], auditor: string, payout: string,
): Promise<string | null> {
  const operators = await Promise.all([...new Set(owners.map((owner) => getAddress(owner)))]
    .map(async (owner) => ({ owner, payout: getAddress(await suite.auditorRegistry.payoutOfAt(owner, epoch)) })))
  return operators.some((operator) => isOwnAgent(operator, auditor, payout))
    ? `agent ${agentId} is owned by this auditor, its payout address or another key with that payout address`
    : null
}

/**
 * Publishes one TEE attestation report (`submitTeeAttestations`). The epoch, the agent's round and its owner are
 * compare-and-set guards on chain, read right before sending. Skipped when: the module is not configured; this auditor
 * lacks the TEE role; the agent is the auditor's own (`ownAgentRefusal`); this payout already reported the same level and
 * image in the round (another one replaces its earlier attestation; a NONE is a vote of its own); or the verdict is NONE
 * for an agent with no unexpired attestation (a seller that never claimed a TEE is not audited: a NONE only revokes). An
 * invalid result is refused, such as a level above NONE without an image digest, or a NONE with one. An inconclusive
 * verdict is never sent, and a NONE only when the result says it judged a quote (`inconclusive: false`). A result that
 * leaves out its agent, owner, epoch or round, or names others than the target's, is refused. A NODE only because the
 * seller sent no upstream evidence waits while the owner's FULL_STACK is unexpired, or this payout's own FULL_STACK
 * report of that image stands: the seller may have failed to fetch the evidence just now. If it stays away, the
 * FULL_STACK expires on its own.
 *
 * A level is refused for an agent a contract owns, until there is a design for attestations per peer. A NONE is not, so
 * whatever is attested can be revoked.
 *
 * A NONE is bound to the owner the unexpired attestation was confirmed for, as the contract requires: that owner gets
 * the attestation back with the agent, so moving the agent to another wallet does not protect it from a revocation.
 *
 * A NONE that `hold` takes goes to the other auditors first, so that a single one does not warn the seller.
 */
export async function submitTeeAttestation(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  agentId: bigint
  verdict: TeeLevelVerdictLike
  /** Canonical hash of the stored verification record. */
  evidenceHash: string
  hold?: (none: TeeAuditMessage) => Promise<boolean>
}): Promise<PublishOutcome & { level: TeeLevelValue }> {
  const { suite, agentId } = input
  const { tee } = suite
  const level = input.verdict.level as TeeLevelValue
  if (level !== TEE_LEVEL.NONE && level !== TEE_LEVEL.NODE && level !== TEE_LEVEL.FULL_STACK) {
    return { level, ...outcome('refused', `unknown TEE level ${input.verdict.level}`) }
  }
  if (!tee) return { level, ...outcome('skipped', 'no TEE attestation audits contract is configured') }
  if (input.verdict.inconclusive !== undefined && typeof input.verdict.inconclusive !== 'boolean') {
    return { level, ...outcome('refused', 'the result\'s inconclusive must be true or false') }
  }
  if (input.verdict.inconclusive === true) {
    return { level, ...outcome('skipped', `the check was inconclusive, so nothing is reported: ${input.verdict.reason}`) }
  }
  if (level === TEE_LEVEL.NONE && (input.verdict.imageDigest ?? null) !== null) {
    return { level, ...outcome('refused', 'a NONE names no image, so its imageDigest must be null') }
  }
  if (level === TEE_LEVEL.NONE && input.verdict.inconclusive !== false) {
    return { level, ...outcome('skipped', 'a NONE is a revocation vote only from a result that judged a quote (inconclusive: false)') }
  }
  const observed = observedOf(input.verdict)
  if (observed instanceof Error) return { level, ...outcome('refused', observed.message) }
  if (observed.agentId !== agentId) {
    return { level, ...outcome('refused', `the result is for agent ${observed.agentId}, not agent ${agentId}`) }
  }
  if (!BYTES32.test(input.evidenceHash.toLowerCase()) || input.evidenceHash === ZeroHash) {
    return { level, ...outcome('refused', 'the evidence hash must be a non-zero bytes32') }
  }
  const imageDigest = level === TEE_LEVEL.NONE ? ZeroHash : input.verdict.imageDigest?.toLowerCase() ?? null
  if (!imageDigest || !BYTES32.test(imageDigest)) return { level, ...outcome('refused', 'a level above NONE needs the approved image digest, as 0x and 64 hex digits') }
  if (level !== TEE_LEVEL.NONE && imageDigest === ZeroHash) {
    return { level, ...outcome('refused', 'the result names the zero image digest; a level above NONE needs the approved one') }
  }
  const self = getAddress(await input.signer.getAddress())
  const revoke = level === TEE_LEVEL.NONE
  const read = async () => {
    const epoch = await tee.currentEpoch()
    const [round, currentOwner, payout, canAct, latest] = await Promise.all([
      tee.currentRound(agentId),
      suite.agentOwner(agentId),
      suite.auditorRegistry.payoutOfAt(self, epoch),
      suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.TEE_ATTESTATION),
      tee.latestAttestation(agentId),
    ])
    const unexpired = latest.level !== TEE_LEVEL.NONE && epoch < latest.validUntilEpoch
    return {
      epoch, round, currentOwner: getAddress(currentOwner), payout, canAct, unexpired,
      liveFullStack: unexpired && latest.level === TEE_LEVEL.FULL_STACK && getAddress(latest.owner) === getAddress(currentOwner),
      /** Who the report is bound to (`_revokeTargetOwner` for a NONE). */
      owner: getAddress(revoke && unexpired ? latest.owner : currentOwner),
    }
  }
  const state = await read()
  if (observed.owner !== state.owner) {
    if (observed.owner === state.currentOwner) {
      return { level, ...outcome('skipped', `the result is for ${observed.owner}, but agent ${agentId}'s unexpired attestation is its previous owner's (${state.owner})`) }
    }
    return { level, ...outcome('refused', `the result was observed for owner ${observed.owner}; agent ${agentId} is owned by ${state.currentOwner} now`) }
  }
  if (observed.epoch !== state.epoch) {
    return { level, ...outcome('refused', `the result was observed in epoch ${observed.epoch}; the current epoch is ${state.epoch}`) }
  }
  if (observed.round !== state.round) {
    return { level, ...outcome('refused', `the result was observed in round ${observed.round}; agent ${agentId} is in round ${state.round} now, so check it again`) }
  }
  if (!state.canAct) return { level, ...outcome('skipped', `${self} does not hold the TEE attestation role in epoch ${state.epoch}`) }
  const own = await ownAgentRefusal(suite, state.epoch, agentId, [state.currentOwner, state.owner], self, state.payout)
  if (own) return { level, ...outcome('skipped', own) }
  if (!revoke && !WALLET_CODE.test(await suite.provider.getCode(state.owner))) {
    return { level, ...outcome('refused', `agent ${agentId} is owned by a contract (${state.owner}); only sellers that use their own wallet can be attested for now`) }
  }
  if (revoke && !state.unexpired) {
    return { level, ...outcome('skipped', `agent ${agentId} has no unexpired attestation to revoke: ${input.verdict.reason}`) }
  }
  if (level === TEE_LEVEL.NODE && state.liveFullStack) {
    if (typeof input.verdict.upstreamAbsent !== 'boolean') {
      return { level, ...outcome('refused', `agent ${agentId} is attested FULL_STACK, so a NODE result must say with upstreamAbsent (true or false) whether its upstream evidence was missing`) }
    }
    if (input.verdict.upstreamAbsent) {
      return { level, ...outcome('skipped', `agent ${agentId} is attested FULL_STACK and sent no upstream evidence this time, so nothing is reported yet: ${input.verdict.reason}`) }
    }
  }
  const audit = {
    auditor: self, epoch: state.epoch, round: state.round, agentId, owner: state.owner,
    level, imageDigest, evidenceHash: input.evidenceHash, signature: '0x',
  }
  if (level === TEE_LEVEL.NODE && input.verdict.upstreamAbsent === true) {
    // Only the contract knows what this payout reported last: it refuses exactly that report as a repetition.
    const standing = await tee.simulateSubmit(self, [{ ...audit, level: TEE_LEVEL.FULL_STACK }]).then(() => null, (error: unknown) => {
      const name = tee.errorName(error)
      if (!name) throw error
      return name
    })
    if (standing === 'AlreadyReported') {
      return { level, ...outcome('skipped', `this payout reported agent ${agentId} FULL_STACK and it sent no upstream evidence this time, so nothing is reported yet: ${input.verdict.reason}`) }
    }
  }
  try {
    await tee.simulateSubmit(self, [audit])
  } catch (error) {
    if (tee.errorName(error) === 'AlreadyReported') {
      return { level, ...outcome('already', `this payout already reported agent ${agentId} with the same result in round ${state.round}`) }
    }
    return { level, ...outcome('refused', `submitTeeAttestations would revert: ${revertReason(error, (e) => tee.errorName(e))}`) }
  }
  // The guards again, right before sending: a stale epoch, round or owner reverts on chain anyway, but costs gas.
  const again = await read()
  if (again.epoch !== state.epoch || again.round !== state.round || again.owner !== state.owner) {
    return { level, ...outcome('refused', 'the epoch, round or owner changed while preparing; run again') }
  }
  if (revoke && await input.hold?.(audit)) {
    return { level, ...outcome('skipped', `agent ${agentId} failed the check (${input.verdict.reason}); the NONE goes to the other auditors first (\`verifier exchange\`)`) }
  }
  const sent = await tee.submitTeeAttestations(input.signer, [audit])
  return { level, ...outcome('sent', `reported level ${level} for agent ${agentId} (round ${state.round})`, sent.hash) }
}

/** What the result was observed for, parsed; an Error when a field is missing or malformed. */
function observedOf(verdict: TeeLevelVerdictLike): { agentId: bigint; owner: string; epoch: bigint; round: bigint } | Error {
  // A result file is unchecked JSON, so any of them can be missing.
  const missing = (['agentId', 'owner', 'epoch', 'round'] as const).filter((field) => verdict[field] === undefined || verdict[field] === null)
  if (missing.length > 0) return new Error(`the result does not say which ${missing.join(', ')} it was observed for`)
  const uint = (value: string | number): bigint => {
    if (!/^\d+$/.test(String(value))) throw new Error(`${JSON.stringify(value)} is not a whole number`)
    return BigInt(value)
  }
  try {
    return { agentId: uint(verdict.agentId), owner: getAddress(verdict.owner), epoch: uint(verdict.epoch), round: uint(verdict.round) }
  } catch (error) {
    return new Error(`the result's agentId, owner, epoch or round is malformed: ${(error as Error).message}`)
  }
}
