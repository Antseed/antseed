import { getAddress, type AbstractSigner } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { outcome, revertReason, type PublishOutcome } from './outcome.js'

/**
 * One epoch of the shared verification rewards pool, as the rewards contract reports it: the credits every audit granted
 * the auditor's payout recipient for the epoch, out of all credits of the epoch.
 */
export interface AuditorRewardRow {
  epoch: bigint
  /** Payout recipient credited for this epoch (`payoutOfAt(auditor, epoch)` or explicit `--recipient`). */
  recipient: string
  credits: bigint
  totalCredits: bigint
  reward: bigint
  overflowToReserve: bigint
  claimed: boolean
  claimable: boolean
}

/**
 * Whether `row` is due to be claimed: claimable, not yet claimed, and has a non-zero gross share.
 * A credited row whose reward rounds to 0 still settles its share above the cap to the emissions
 * reserve, so it is claimed too.
 */
export function isClaimableRewardRow(row: AuditorRewardRow): boolean {
  return row.claimable && !row.claimed && row.reward + row.overflowToReserve > 0n
}

/**
 * The auditor's verification rewards per epoch. Claimability is read (`isClaimable`), never computed. Epochs before the
 * rewards contract's first epoch have none. When `recipient` is provided, credits are read directly for that payout
 * address instead of looking up `auditorRegistry.payoutOfAt`, so rewards earned under a prior payout address stay
 * inspectable and claimable after an auditor registry swap.
 */
export async function auditorRewards(input: {
  suite: VerificationV2Suite
  auditor: string
  epochs: readonly bigint[]
  recipient?: string
}): Promise<AuditorRewardRow[]> {
  const { suite } = input
  const auditor = getAddress(input.auditor)
  const fixedRecipient = input.recipient ? getAddress(input.recipient) : null
  const first = await suite.rewards.firstEpoch()
  const rows: AuditorRewardRow[] = []
  for (const epoch of input.epochs) {
    if (epoch < first) continue
    const [recipient, claimable] = await Promise.all([
      fixedRecipient ? Promise.resolve(fixedRecipient) : suite.auditorRegistry.payoutOfAt(auditor, epoch),
      suite.rewards.isClaimable(epoch),
    ])
    const [credits, totalCredits, pending, claimed] = await Promise.all([
      suite.rewards.recipientCredits(epoch, recipient),
      suite.rewards.epochTotalCredits(epoch),
      suite.rewards.pendingAuditorReward(recipient, epoch),
      suite.rewards.claimed(epoch, recipient),
    ])
    rows.push({
      epoch, recipient: getAddress(recipient), credits, totalCredits,
      reward: pending.reward, overflowToReserve: pending.overflowToReserve, claimed, claimable,
    })
  }
  return rows
}

/**
 * Claims every claimable, unclaimed reward of these rows, one transaction per epoch. Only the payout address can claim,
 * so a row paid to another address than the signer's is refused, and the reason says how to claim it.
 */
export async function claimAuditorRewards(input: { suite: VerificationV2Suite; signer: AbstractSigner; rows: readonly AuditorRewardRow[] }): Promise<PublishOutcome[]> {
  const { suite } = input
  const due = input.rows.filter(isClaimableRewardRow)
  if (due.length === 0) return [outcome('skipped', 'nothing claimable')]
  const self = getAddress(await input.signer.getAddress())
  const results: PublishOutcome[] = []
  for (const row of due) {
    if (row.recipient !== self) {
      results.push(outcome('refused', `epoch ${row.epoch} is paid to ${row.recipient}, and only that wallet can claim it: run this with --recipient ${row.recipient} and --keystore <its keystore>, or call claimAuditorReward(${row.epoch}) on the rewards contract from it`))
      continue
    }
    try {
      await suite.rewards.simulate(self, 'claimAuditorReward', row.epoch)
    } catch (error) {
      results.push(outcome('refused', `claim of epoch ${row.epoch} for ${row.recipient} would revert: ${revertReason(error, (e) => suite.rewards.errorName(e))}`))
      continue
    }
    const sent = await suite.rewards.claimAuditorReward(input.signer, row.epoch)
    results.push(outcome('sent', `claimed epoch ${row.epoch} for ${row.recipient}`, sent.hash))
  }
  return results
}
