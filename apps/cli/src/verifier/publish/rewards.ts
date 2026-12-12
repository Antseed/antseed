import { getAddress, type AbstractSigner } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { dutyTurn, readDutyRoster, remainderWindow } from './duty.js'
import { outcome, revertReason, type PublishOutcome } from './outcome.js'

/** One audit's credits and reward for one epoch, as the rewards contract reports them. */
export interface AuditorRewardRow {
  audit: 'kbf' | 'billing'
  auditAddress: string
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
 * The auditor's rewards per paid audit (KBF V2, billing) and epoch. Claimability is read (`isClaimable`), never
 * computed. Epochs before the rewards contract's first epoch have none.
 */
export async function auditorRewards(input: { suite: VerificationV2Suite; auditor: string; epochs: readonly bigint[] }): Promise<AuditorRewardRow[]> {
  const { suite } = input
  const auditor = getAddress(input.auditor)
  const first = await suite.rewards.firstEpoch()
  const audits = [['kbf', suite.addresses.kbfAuditsV2], ['billing', suite.addresses.billingAudits]] as const
  const rows: AuditorRewardRow[] = []
  for (const epoch of input.epochs) {
    if (epoch < first) continue
    const [recipient, claimable] = await Promise.all([suite.auditorRegistry.payoutOfAt(auditor, epoch), suite.rewards.isClaimable(epoch)])
    for (const [audit, auditAddress] of audits) {
      const [credits, totalCredits, pending, claimed] = await Promise.all([
        suite.rewards.recipientCredits(auditAddress, epoch, recipient),
        suite.rewards.epochTotalCredits(auditAddress, epoch),
        suite.rewards.pendingAuditorReward(auditAddress, recipient, epoch),
        suite.rewards.claimed(auditAddress, epoch, recipient),
      ])
      rows.push({
        audit, auditAddress, epoch, recipient: getAddress(recipient), credits, totalCredits,
        reward: pending.reward, overflowToReserve: pending.overflowToReserve, claimed, claimable,
      })
    }
  }
  return rows
}

/**
 * Claims every claimable, unclaimed, non-zero reward of these rows, per recipient, in batches the contract accepts.
 * The claim is permissionless and pays the recipient, so the hot auditor key can claim for a cold payout wallet.
 */
export async function claimAuditorRewards(input: { suite: VerificationV2Suite; signer: AbstractSigner; rows: readonly AuditorRewardRow[] }): Promise<PublishOutcome[]> {
  const { suite } = input
  const due = input.rows.filter((row) => row.claimable && !row.claimed && row.reward > 0n)
  if (due.length === 0) return [outcome('skipped', 'nothing claimable')]
  const batch = Math.max(1, await suite.rewards.maxBatchClaims())
  const self = await input.signer.getAddress()
  const byRecipient = new Map<string, AuditorRewardRow[]>()
  for (const row of due) byRecipient.set(row.recipient, [...(byRecipient.get(row.recipient) ?? []), row])
  const results: PublishOutcome[] = []
  for (const [recipient, rows] of byRecipient) {
    for (let start = 0; start < rows.length; start += batch) {
      const claims = rows.slice(start, start + batch).map((row) => ({ audit: row.auditAddress, epoch: row.epoch }))
      try {
        await suite.rewards.simulate(self, 'claimAuditorRewardsBatch', claims.map((c) => c.audit), claims.map((c) => c.epoch), recipient)
      } catch (error) {
        results.push(outcome('refused', `claim for ${recipient} would revert: ${revertReason(error, (e) => suite.rewards.errorName(e))}`))
        continue
      }
      const sent = await suite.rewards.claimAuditorRewardsBatch(input.signer, claims, recipient)
      results.push(outcome('sent', `claimed ${claims.length} reward(s) for ${recipient}`, sent.hash))
    }
  }
  return results
}

/**
 * Settles the part of `epoch`'s auditor budget no audit can pay, once it is claimable, when it is this auditor's duty
 * (anyone may, one should): the remainder window is the current epoch, in percentage turns.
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
