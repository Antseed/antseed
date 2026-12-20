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
 * Claims every claimable, unclaimed reward of these rows, one transaction per epoch. A row paid to the signer uses
 * `claimAuditorReward`; one paid to another address (a cold payout wallet) uses the permissionless
 * `claimAuditorRewardFor`, which still pays that recipient.
 */
export async function claimAuditorRewards(input: { suite: VerificationV2Suite; signer: AbstractSigner; rows: readonly AuditorRewardRow[] }): Promise<PublishOutcome[]> {
  const { suite } = input
  const due = input.rows.filter(isClaimableRewardRow)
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

async function latestBlockTimestamp(suite: VerificationV2Suite): Promise<number> {
  const block = await suite.provider.getBlock('latest')
  if (!block) throw new Error('could not read the latest block')
  return block.timestamp
}

/**
 * Settles the budget of an epoch nobody earned credits in, once it is claimable, when it is this auditor's duty
 * (anyone may, one should): the remainder window is the current epoch. Reads fresh chain time right before
 * simulating and sending so a slow multi-epoch batch never broadcasts after its duty turn expires.
 */
export async function settleRewardsRemainder(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  epoch: bigint
  /** Optional explicit timestamp (or reader) for tests; defaults to fresh `provider.getBlock('latest')`. */
  now?: number | (() => Promise<number>)
  force?: boolean
}): Promise<PublishOutcome> {
  const { suite, epoch } = input
  if (await suite.rewards.epochRemainderSettled(epoch)) return outcome('already', `epoch ${epoch}'s remainder is already settled`)
  if (!await suite.rewards.isClaimable(epoch)) return outcome('skipped', `epoch ${epoch} is not claimable yet`)
  const pending = await suite.rewards.pendingEpochRemainder(epoch)
  if (pending === 0n) return outcome('skipped', `epoch ${epoch} has no remainder to settle`)
  const self = await input.signer.getAddress()
  const readNow = typeof input.now === 'function'
    ? input.now
    : input.now !== undefined
      ? async () => input.now as number
      : () => latestBlockTimestamp(suite)
  const current = await suite.registry.currentEpoch()
  const [window, { roster, active }, now] = await Promise.all([
    remainderWindow(suite, current),
    readDutyRoster(suite, current),
    readNow(),
  ])
  const turn = dutyTurn({ epoch: current, roster, self, window, now, active, force: input.force === true })
  if (!turn.onDuty) return outcome('not-on-duty', turn.reason)
  if (await suite.rewards.epochRemainderSettled(epoch)) return outcome('already', `epoch ${epoch}'s remainder was settled meanwhile`)
  // Re-check turn with fresh chain time right before simulation & broadcast when using live time.
  if (typeof input.now !== 'number') {
    const freshNow = await readNow()
    const freshTurn = dutyTurn({ epoch: current, roster, self, window, now: freshNow, active, force: input.force === true })
    if (!freshTurn.onDuty) return outcome('not-on-duty', freshTurn.reason)
  }
  try {
    await suite.rewards.simulate(self, 'settleEpochRemainder', epoch)
  } catch (error) {
    return outcome('refused', `settleEpochRemainder would revert: ${revertReason(error, (e) => suite.rewards.errorName(e))}`)
  }
  const sent = await suite.rewards.settleEpochRemainder(input.signer, epoch)
  return outcome('sent', `settled epoch ${epoch}'s remainder (${pending})`, sent.hash)
}
