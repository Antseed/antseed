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
}

const BYTES32 = /^0x[0-9a-f]{64}$/

/**
 * Publishes one TEE attestation report (`submitTeeAttestation`). The epoch, the agent's round and its owner are
 * compare-and-set guards on chain, read right before sending. Skipped when: this auditor lacks the TEE role; the
 * agent is owned by the auditor or its payout; this payout already reported the same kind (attest or revoke) in the
 * round; or the verdict is NONE for an agent with no live attestation (a seller that never claimed a TEE is not
 * audited: a NONE only revokes). A level above NONE needs an image digest.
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
