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
  const { boundaries } = suite
  const epoch = input.epoch ?? await suite.registry.currentEpoch()
  if (!boundaries) return { epoch, ...outcome('skipped', 'the epoch boundaries contract is not configured') }
  const self = await input.signer.getAddress()
  const done = async () => (await boundaries.epochStartBlock(epoch)) !== 0n
  if (await done()) return { epoch, ...outcome('already', `epoch ${epoch}'s first block is already recorded`) }
  const [window, { roster, active }] = await Promise.all([boundaryWindow(suite, epoch), readDutyRoster(suite, epoch)])
  const startedAt = performance.now()
  const turnNow = () => dutyTurn({
    epoch, roster, self, window, now: input.now + (performance.now() - startedAt) / 1_000, active, force: input.force === true,
  })
  const turn = turnNow()
  if (!turn.onDuty) return { epoch, ...outcome('not-on-duty', turn.reason) }
  const proof = await boundaries.buildBoundaryProof(epoch)
  if (!proof) return { epoch, ...outcome('skipped', `no block of epoch ${epoch} exists yet`) }
  // The contract proves the first block through blockhash(), which is zero for the block a call runs in: until a
  // later block is mined (the epoch's first seconds) the proof reverts NonCanonicalBlock, so wait for the next tick.
  const latest = await boundaries.latestBlockNumber()
  if (proof.blockNumber >= latest) {
    return { epoch, ...outcome('skipped', `block ${proof.blockNumber}, epoch ${epoch}'s first, is the chain head; it is provable once the next block is mined`) }
  }
  // The last reads before sending: another auditor may have recorded it meanwhile.
  if (await done()) return { epoch, ...outcome('already', `epoch ${epoch}'s first block was recorded meanwhile`) }
  // Building the proof takes many reads: the turn may have passed to the next auditor.
  const still = turnNow()
  if (!still.onDuty) return { epoch, ...outcome('not-on-duty', still.reason) }
  try {
    await boundaries.simulate(self, 'recordEpochStartBlock', proof.epoch, proof.firstHeader, proof.previousHeader)
  } catch (error) {
    return { epoch, ...outcome('refused', `recordEpochStartBlock would revert: ${revertReason(error, (e) => boundaries.errorName(e))}`) }
  }
  const sent = await boundaries.recordEpochStartBlock(input.signer, proof)
  return { epoch, ...outcome('sent', `recorded block ${proof.blockNumber} as epoch ${epoch}'s first (${turn.reason})`, sent.hash) }
}
