import { ZeroHash, getAddress, type AbstractSigner } from 'ethers'
import { AUDITOR_ROLE, TEE_LEVEL, type TeeLevelValue, type VerificationV2Suite } from '@antseed/node/payments'
import { outcome, revertReason, type PublishOutcome } from './outcome.js'

/**
 * What `teeLevelFromVerify` of `@antseed/antseed-verifier` returns for one verify result: the level the claims
 * support and the approved image digest they name. The mapping lives in that package; the CLI only publishes it.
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
  /** The agent, its owner and the epoch the result was observed for, when recorded: each must match the target. */
  agentId?: string | number
  owner?: string
  epoch?: string | number
}

const BYTES32 = /^0x[0-9a-f]{64}$/

/**
 * Publishes one TEE attestation report (`submitTeeAttestation`). The epoch, the agent's round and its owner are
 * compare-and-set guards on chain, read right before sending. Skipped when: this auditor lacks the TEE role; the
 * agent is owned by the auditor or its payout; this payout already reported the same kind (attest or revoke) in the
 * round; or the verdict is NONE for an agent with no live attestation (a seller that never claimed a TEE is not
 * audited: a NONE only revokes). A level above NONE needs an image digest. An inconclusive verdict is never sent, and
 * a NONE only when the result says it judged a quote (`inconclusive: false`). A result that names another agent,
 * owner or epoch than the target's is refused.
 */
export async function submitTeeAttestation(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  agentId: bigint
  verdict: TeeLevelVerdictLike
  /** Canonical hash of the stored verification record. */
  evidenceHash: string
}): Promise<PublishOutcome & { level: TeeLevelValue }> {
  const { suite, agentId } = input
  const level = input.verdict.level as TeeLevelValue
  if (level !== TEE_LEVEL.NONE && level !== TEE_LEVEL.NODE && level !== TEE_LEVEL.FULL_STACK) {
    return { level, ...outcome('skipped', `unknown TEE level ${input.verdict.level}`) }
  }
  if (input.verdict.inconclusive === true) {
    return { level, ...outcome('skipped', `the check was inconclusive, so nothing is reported: ${input.verdict.reason}`) }
  }
  if (level === TEE_LEVEL.NONE && input.verdict.inconclusive !== false) {
    return { level, ...outcome('skipped', 'a NONE is a revocation vote only from a result that judged a quote (inconclusive: false)') }
  }
  const observed = observedOf(input.verdict)
  if (observed instanceof Error) return { level, ...outcome('refused', observed.message) }
  if (observed.agentId !== undefined && observed.agentId !== agentId) {
    return { level, ...outcome('refused', `the result is for agent ${observed.agentId}, not agent ${agentId}`) }
  }
  if (!BYTES32.test(input.evidenceHash.toLowerCase()) || input.evidenceHash === ZeroHash) {
    return { level, ...outcome('skipped', 'the evidence hash must be a non-zero bytes32') }
  }
  const imageDigest = level === TEE_LEVEL.NONE ? ZeroHash : input.verdict.imageDigest?.toLowerCase() ?? null
  if (!imageDigest || !BYTES32.test(imageDigest)) return { level, ...outcome('skipped', 'a level above NONE needs the approved image digest') }
  const self = getAddress(await input.signer.getAddress())
  const read = async () => {
    const epoch = await suite.tee.currentEpoch()
    const [round, owner, payout, canAct, latest, live] = await Promise.all([
      suite.tee.currentRound(agentId),
      suite.agentOwner(agentId),
      suite.auditorRegistry.payoutOfAt(self, epoch),
      suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.TEE_ATTESTATION),
      suite.tee.latestAttestation(agentId),
      suite.tee.isTeeVerified(agentId),
    ])
    return { epoch, round, owner, payout: getAddress(payout), canAct, latest, live }
  }
  const state = await read()
  if (observed.owner !== undefined && observed.owner !== getAddress(state.owner)) {
    return { level, ...outcome('refused', `the result was observed for owner ${observed.owner}; agent ${agentId} is owned by ${state.owner} now`) }
  }
  if (observed.epoch !== undefined && observed.epoch !== state.epoch) {
    return { level, ...outcome('refused', `the result was observed in epoch ${observed.epoch}; the current epoch is ${state.epoch}`) }
  }
  if (!state.canAct) return { level, ...outcome('skipped', `${self} does not hold the TEE attestation role in epoch ${state.epoch}`) }
  if (state.owner === self || state.owner === state.payout) {
    return { level, ...outcome('skipped', `agent ${agentId} is owned by this auditor or its payout`) }
  }
  if (level === TEE_LEVEL.NONE && !state.live) {
    return { level, ...outcome('skipped', `agent ${agentId} has no live attestation to revoke: ${input.verdict.reason}`) }
  }
  if (await suite.tee.hasReported(agentId, level === TEE_LEVEL.NONE, state.payout)) {
    return { level, ...outcome('already', `this payout already reported agent ${agentId} in round ${state.round}`) }
  }
  const attestation = {
    expectedEpoch: state.epoch, expectedRound: state.round, agentId, expectedOwner: state.owner,
    level, imageDigest, evidenceHash: input.evidenceHash,
  }
  try {
    await suite.tee.simulateAttestation(self, attestation)
  } catch (error) {
    return { level, ...outcome('refused', `submitTeeAttestation would revert: ${revertReason(error, (e) => suite.tee.errorName(e))}`) }
  }
  // The guards again, right before sending: a stale epoch, round or owner reverts on chain anyway, but costs gas.
  const again = await read()
  if (again.epoch !== state.epoch || again.round !== state.round || again.owner !== state.owner) {
    return { level, ...outcome('refused', 'the epoch, round or owner changed while preparing; run again') }
  }
  const sent = await suite.tee.submitTeeAttestation(input.signer, attestation)
  return { level, ...outcome('sent', `reported level ${level} for agent ${agentId} (round ${state.round})`, sent.hash) }
}

/** The result's recorded agent, owner and epoch, parsed; an Error when one is malformed. */
function observedOf(verdict: TeeLevelVerdictLike): { agentId?: bigint; owner?: string; epoch?: bigint } | Error {
  try {
    return {
      ...(verdict.agentId !== undefined ? { agentId: BigInt(verdict.agentId) } : {}),
      ...(verdict.owner !== undefined ? { owner: getAddress(verdict.owner) } : {}),
      ...(verdict.epoch !== undefined ? { epoch: BigInt(verdict.epoch) } : {}),
    }
  } catch (error) {
    return new Error(`the result's agentId, owner or epoch is malformed: ${(error as Error).message}`)
  }
}
