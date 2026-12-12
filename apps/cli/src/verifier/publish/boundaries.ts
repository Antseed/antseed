import type { AbstractSigner } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { boundaryWindow, dutyTurn, readDutyRoster } from './duty.js'
import { outcome, revertReason, type PublishOutcome } from './outcome.js'

/**
 * Records the first block of `epoch` on `AntseedEpochBoundaries`, when it is this auditor's duty (`duty.ts`): the two
 * RLP headers (the first block at or after the epoch's start and its parent) are built from the RPC, checked against
 * their block hashes locally, simulated, then sent. Nothing on chain reads the boundary yet, so a missed one is
 * reported, not chased.
 */
export async function recordEpochBoundary(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  /** Defaults to the current epoch. */
  epoch?: bigint
  /** Unix seconds on the chain's clock. */
  now: number
  force?: boolean
}): Promise<PublishOutcome & { epoch: bigint }> {
  const { suite } = input
  const epoch = input.epoch ?? await suite.registry.currentEpoch()
  const self = await input.signer.getAddress()
  const done = async () => (await suite.boundaries.epochStartBlock(epoch)) !== 0n
  if (await done()) return { epoch, ...outcome('already', `epoch ${epoch}'s first block is already recorded`) }
  const [window, { roster, active }] = await Promise.all([boundaryWindow(suite, epoch), readDutyRoster(suite, epoch)])
  const turn = dutyTurn({ epoch, roster, self, window, now: input.now, active, force: input.force === true })
  if (!turn.onDuty) return { epoch, ...outcome('not-on-duty', turn.reason) }
  const proof = await suite.boundaries.buildBoundaryProof(epoch)
  if (!proof) return { epoch, ...outcome('skipped', `no block of epoch ${epoch} exists yet`) }
  // The last reads before sending: another auditor may have recorded it meanwhile.
  if (await done()) return { epoch, ...outcome('already', `epoch ${epoch}'s first block was recorded meanwhile`) }
  try {
    await suite.boundaries.simulate(self, 'recordEpochStartBlock', proof.epoch, proof.firstHeader, proof.previousHeader)
  } catch (error) {
    return { epoch, ...outcome('refused', `recordEpochStartBlock would revert: ${revertReason(error, (e) => suite.boundaries.errorName(e))}`) }
  }
  const sent = await suite.boundaries.recordEpochStartBlock(input.signer, proof)
  return { epoch, ...outcome('sent', `recorded block ${proof.blockNumber} as epoch ${epoch}'s first (${turn.reason})`, sent.hash) }
}
