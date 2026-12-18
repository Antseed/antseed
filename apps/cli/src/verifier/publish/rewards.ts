import { getAddress, type AbstractSigner } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { dutyTurn, readDutyRoster, remainderWindow } from './duty.js'
import { outcome, revertReason, type PublishOutcome } from './outcome.js'

/**
 * One epoch of the shared verification rewards pool, as the rewards contract reports it: the credits every audit granted
 * the auditor's payout recipient for the epoch, out of all credits of the epoch.
 */
export interface AuditorRewardRow {
  epoch: bigint
  /** `payoutOfAt(auditor, epoch)`: credits of the epoch went there. */
  recipient: string
  credits: bigint
  totalCredits: bigint
  reward: bigint
  overflowToReserve: bigint
  claimed: boolean
  claimable: boolean
}

/**
 * The auditor's verification rewards per epoch. Claimability is read (`isClaimable`), never computed. Epochs before the
 * rewards contract's first epoch have none.
 */
export async function auditorRewards(input: { suite: VerificationV2Suite; auditor: string; epochs: readonly bigint[] }): Promise<AuditorRewardRow[]> {
  const { suite } = input
  const auditor = getAddress(input.auditor)
  const first = await suite.rewards.firstEpoch()
  const rows: AuditorRewardRow[] = []
  for (const epoch of input.epochs) {
    if (epoch < first) continue
    const [recipient, claimable] = await Promise.all([suite.auditorRegistry.payoutOfAt(auditor, epoch), suite.rewards.isClaimable(epoch)])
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
 * Claims every claimable, unclaimed reward of these rows, one transaction per epoch. A row paid to the signer uses
 * `claimAuditorReward`; one paid to another address (a cold payout wallet) uses the permissionless
 * `claimAuditorRewardFor`, which still pays that recipient.
 */
export async function claimAuditorRewards(input: { suite: VerificationV2Suite; signer: AbstractSigner; rows: readonly AuditorRewardRow[] }): Promise<PublishOutcome[]> {
  const { suite } = input
  // A credited row whose reward rounds to 0 still settles its share above the cap to the reserve, so it is claimed too.
  const due = input.rows.filter((row) => row.claimable && !row.claimed && row.reward + row.overflowToReserve > 0n)
  if (due.length === 0) return [outcome('skipped', 'nothing claimable')]
  const self = getAddress(await input.signer.getAddress())
  const results: PublishOutcome[] = []
  for (const row of due) {
    const own = row.recipient === self
    try {
      if (own) await suite.rewards.simulate(self, 'claimAuditorReward', row.epoch)
      else await suite.rewards.simulate(self, 'claimAuditorRewardFor', row.epoch, row.recipient)
    } catch (error) {
      results.push(outcome('refused', `claim of epoch ${row.epoch} for ${row.recipient} would revert: ${revertReason(error, (e) => suite.rewards.errorName(e))}`))
      continue
    }
    const sent = own
      ? await suite.rewards.claimAuditorReward(input.signer, row.epoch)
      : await suite.rewards.claimAuditorRewardFor(input.signer, row.epoch, row.recipient)
    results.push(outcome('sent', `claimed epoch ${row.epoch} for ${row.recipient}`, sent.hash))
  }
  return results
}

/**
 * Settles the budget of an epoch nobody earned credits in, once it is claimable, when it is this auditor's duty
 * (anyone may, one should): the remainder window is the current epoch.
 */
export async function settleRewardsRemainder(input: { suite: VerificationV2Suite; signer: AbstractSigner; epoch: bigint; now: number; force?: boolean }): Promise<PublishOutcome> {
  const { suite, epoch } = input
  if (await suite.rewards.epochRemainderSettled(epoch)) return outcome('already', `epoch ${epoch}'s remainder is already settled`)
  if (!await suite.rewards.isClaimable(epoch)) return outcome('skipped', `epoch ${epoch} is not claimable yet`)
  const pending = await suite.rewards.pendingEpochRemainder(epoch)
  if (pending === 0n) return outcome('skipped', `epoch ${epoch} has no remainder to settle`)
  const self = await input.signer.getAddress()
  const current = await suite.registry.currentEpoch()
  const [window, { roster, active }] = await Promise.all([remainderWindow(suite, current), readDutyRoster(suite, current)])
  const turn = dutyTurn({ epoch: current, roster, self, window, now: input.now, active, force: input.force === true })
  if (!turn.onDuty) return outcome('not-on-duty', turn.reason)
  if (await suite.rewards.epochRemainderSettled(epoch)) return outcome('already', `epoch ${epoch}'s remainder was settled meanwhile`)
  try {
    await suite.rewards.simulate(self, 'settleEpochRemainder', epoch)
  } catch (error) {
    return outcome('refused', `settleEpochRemainder would revert: ${revertReason(error, (e) => suite.rewards.errorName(e))}`)
  }
  const sent = await suite.rewards.settleEpochRemainder(input.signer, epoch)
  return outcome('sent', `settled epoch ${epoch}'s remainder (${pending})`, sent.hash)
}
