/**
 * Payment-channel close flow, as the desktop's Activity view runs it:
 *   1. ask the seller to close cooperatively (instant, no transaction);
 *   2. if that fails or the seller cannot, the authorized wallet requests an
 *      on-chain close (AntseedChannels.requestClose);
 *   3. after the 15-minute grace period it withdraws the unused reserve
 *      (AntseedChannels.withdraw), which returns to the workspace balance.
 * Both transactions must come from the workspace's authorized wallet.
 */
import type { Channel, Usdc } from '../api/types'
import { formatUsd, usdcToBaseUnits, usdcToNumber } from './format'

/** AntseedChannels' grace period between a close request and the withdrawal (mirrors the gateway's CHANNEL_CLOSE_GRACE_MS). */
export const CHANNEL_CLOSE_GRACE_MS = 15 * 60_000

export type ChannelAction = 'cooperative' | 'on-chain' | 'withdraw' | 'none'

/** Statuses the gateway still counts as holding funds. */
export function isOpenChannel(channel: Pick<Channel, 'status'>): boolean {
  return channel.status === 'active' || channel.status === 'open' || channel.status === 'closing' || channel.status === 'withdrawable'
}

/** Not on a contract that only its seller names, which cannot return the reserve. Where that is not known, the check before signing decides. */
export function canExitOnChain(channel: Pick<Channel, 'contract'>): boolean {
  return channel.contract !== null
}

/**
 * The close action a row offers. A cooperative close is tried first while the
 * seller supports it and it has not failed for this channel; otherwise the
 * on-chain request. A requested close offers nothing until the grace period
 * ends, then the withdrawal.
 */
export function channelAction(channel: Channel, cooperativeFailed: boolean): ChannelAction {
  const onChain = canExitOnChain(channel)
  if (channel.status === 'withdrawable') return onChain ? 'withdraw' : 'none'
  if (channel.status !== 'active' && channel.status !== 'open') return 'none'
  return channel.canCooperativeClose && !cooperativeFailed ? 'cooperative' : onChain ? 'on-chain' : 'none'
}

/** When the unused reserve of a requested close can be withdrawn (ms), or null. */
export function withdrawableAt(channel: Pick<Channel, 'closeRequestedAt'>): number | null {
  return channel.closeRequestedAt === null ? null : channel.closeRequestedAt + CHANNEL_CLOSE_GRACE_MS
}

/** "12 min", "45 s": time left until `at`, never negative. */
export function formatCountdown(at: number, now = Date.now()): string {
  const left = Math.max(0, at - now)
  if (left >= 60_000) return `${Math.ceil(left / 60_000)} min`
  return `${Math.ceil(left / 1000)} s`
}

/** The command that sends an on-chain step with the workspace wallet, on the gateway host. */
export function exitCommand(step: 'request' | 'withdraw', channelId: string, buyerIdentity: string): string {
  return `antseed buyer channels ${step === 'request' ? 'request-close' : 'withdraw'} ${channelId} --identity ${buyerIdentity}`
}

/** What a row's status badge says, e.g. "closing · 12 min left". */
export function channelStatusLabel(channel: Channel, now = Date.now()): string {
  if (channel.status === 'withdrawable' && canExitOnChain(channel)) return 'ready to withdraw'
  if (channel.status === 'closing' || channel.status === 'withdrawable') {
    const at = canExitOnChain(channel) ? withdrawableAt(channel) : null
    return at === null ? 'closing' : `closing · ${formatCountdown(at, now)} left`
  }
  if (channel.status === 'timedout') return 'withdrawn'
  return channel.status
}

export type BadgeTone = 'success' | 'warning' | 'info' | 'neutral'

export function channelStatusTone(channel: Pick<Channel, 'status' | 'contract'>): BadgeTone {
  if (channel.status === 'active' || channel.status === 'open') return 'success'
  if (channel.status === 'withdrawable' && canExitOnChain(channel)) return 'warning'
  if (channel.status === 'closing' || channel.status === 'withdrawable') return 'info'
  return 'neutral'
}

const positive = (amount: bigint): bigint => (amount > 0n ? amount : 0n)

/** Unspent reserve that comes back on close, in base units: reserved minus spent, never negative. */
export function unspent(channel: Pick<Channel, 'reserved' | 'spent'>): bigint {
  return positive(usdcToBaseUnits(channel.reserved) - usdcToBaseUnits(channel.spent))
}

/** The most a close returns, in base units: what the chain still holds, if the seller settles nothing more. */
export function heldOnChain(channel: Pick<Channel, 'reserved' | 'spent' | 'settled'>): bigint {
  return channel.settled === null ? unspent(channel) : positive(usdcToBaseUnits(channel.reserved) - usdcToBaseUnits(channel.settled))
}

/**
 * What a close returns: "$0.70", "$0.70–$1.00", "up to $1.00" when all of it can still be settled, or "About $0.70" when the
 * chain was not read. "—" on a contract that cannot return it.
 */
export function formatReturns(channel: Pick<Channel, 'reserved' | 'spent' | 'settled' | 'contract'>): string {
  if (!canExitOnChain(channel)) return '—'
  const held = heldOnChain(channel)
  const most = formatUsd(held)
  if (channel.settled === null) return `About ${most}`
  // Settled past what the buyer's row has signed: the row misses signatures, and the seller can hold one for all of it.
  const least = usdcToBaseUnits(channel.settled) > usdcToBaseUnits(channel.spent) ? 0n : unspent(channel)
  if (least >= held) return most
  return least === 0n || formatUsd(least) === most ? `up to ${most}` : `${formatUsd(least)}–${most}`
}

/** Channels whose grace period ended, the first of them, and the most withdrawing them returns, in base units. */
export function withdrawableSummary(channels: Channel[]): { count: number; amount: bigint; first: Channel | undefined } {
  const ready = channels.filter((channel) => channelAction(channel, true) === 'withdraw')
  return { count: ready.length, amount: ready.reduce((sum, channel) => sum + heldOnChain(channel), 0n), first: ready[0] }
}

/** Open and charged from the wallet's deposits, which a contract only its seller names cannot do. */
const isInDeposits = (channel: Channel): boolean => isOpenChannel(channel) && channel.contract !== null

/**
 * Spend the buyer authorized but the seller has not settled on chain yet, in
 * base units: it is charged from the channel's reserve at the next settlement.
 * A channel the chain was not read for counts as nothing settled, which
 * overstates pending (conservative), as the desktop does. Once a close is
 * requested the reserve cannot be raised, so no more than it can be charged.
 */
export function pendingBaseUnits(channels: Channel[]): bigint {
  return channels.filter(isInDeposits).reduce((sum, channel) => {
    const [spent, reserved] = [usdcToBaseUnits(channel.spent), usdcToBaseUnits(channel.reserved)]
    const signed = channel.closeRequestedAt !== null && spent > reserved ? reserved : spent
    return sum + positive(signed - usdcToBaseUnits(channel.settled))
  }, 0n)
}

/** `pendingBaseUnits` in dollars, to show. */
export function pendingSpend(channels: Channel[]): number {
  return Number(pendingBaseUnits(channels)) / 1e6
}

/**
 * Whether the pending spend is exact beside a wallet with this reserve. The channels must be all of those behind it: the
 * deposits contract reserves what they hold. And each must have signed no less than is settled, or the row misses signatures,
 * and no more than its reserve: the seller cannot settle such a last signature, only an earlier one, which is not known here.
 */
export function isPendingExact(channels: Channel[], reserved: Usdc): boolean {
  const open = channels.filter(isInDeposits)
  const known = open.every(({ settled, spent, reserved: deposit }) => settled !== null
    && usdcToBaseUnits(settled) <= usdcToBaseUnits(spent) && usdcToBaseUnits(spent) <= usdcToBaseUnits(deposit))
  return known && open.reduce((sum, channel) => sum + heldOnChain(channel), 0n) === usdcToBaseUnits(reserved)
}

/** An amount worked out from the channel list: "About $1.20" unless the list is `exact`. */
export function formatFromChannels(amount: number | bigint, list: { exact: boolean } | undefined): string {
  return `${list?.exact ? '' : 'About '}${formatUsd(amount)}`
}

/** Nothing available and nothing waiting in the wallet, yet funds sit in channels: closing them frees it. */
export function isEntireBalanceLocked(wallet: { available: Usdc; reserved: Usdc; walletUsdc: Usdc }): boolean {
  return usdcToNumber(wallet.reserved) > 0 && usdcToNumber(wallet.available) <= 0 && usdcToNumber(wallet.walletUsdc) <= 0
}

/**
 * What the USDC waiting in the workspace wallet is doing. Near the credit
 * limit it stays there and tops the credits up as they are spent.
 */
/**
 * USDC that arrived in the workspace wallet and is on its way into the credits (a card payment or a
 * transfer the buyer has not deposited yet). Not USDC held back because the credits are at their limit.
 */
export function isDepositPending(wallet: { available: Usdc; reserved: Usdc; walletUsdc: Usdc; creditLimit: Usdc | null }): boolean {
  const inWallet = usdcToNumber(wallet.walletUsdc)
  if (inWallet <= 0) return false
  const limit = wallet.creditLimit === null ? 0 : usdcToNumber(wallet.creditLimit)
  const headroom = Math.max(0, limit - usdcToNumber(wallet.available) - usdcToNumber(wallet.reserved))
  return !(limit > 0 && inWallet > headroom)
}

export function walletUsdcMessage(wallet: { available: Usdc; reserved: Usdc; walletUsdc: Usdc; creditLimit: Usdc | null }): string {
  const inWallet = usdcToNumber(wallet.walletUsdc)
  const limit = wallet.creditLimit === null ? 0 : usdcToNumber(wallet.creditLimit)
  const headroom = Math.max(0, limit - usdcToNumber(wallet.available) - usdcToNumber(wallet.reserved))
  if (limit > 0 && inWallet > headroom) return 'Credits are at or near the credit limit, so this USDC waits in the workspace wallet and tops the credits up as they are spent.'
  return 'This USDC is in the workspace wallet and moves into the credits automatically.'
}

/**
 * Copy for a failed cooperative close. Every failure leaves the channel
 * unchanged, and the on-chain close is the way forward unless it cannot return the reserve.
 */
export function cooperativeCloseError(message: string, canExit = true): string {
  if (!canExit) return 'The channel is unchanged; try again shortly. It is on the seller\'s own contract, so an on-chain close cannot return the reserve.'
  const text = message.toLowerCase()
  if (text.includes('already in flight')) return 'A close request to this seller is still waiting for an answer (it gives up after a minute). Close on chain instead, or try again shortly.'
  if (text.includes('busy') || text.includes('still processing')) return 'The seller is still processing a request. Try again shortly, or close on chain.'
  if (text.includes('pending_auth') || text.includes('latest payment authorization')) return 'The seller is waiting for the latest payment authorization. Try again shortly, or close on chain.'
  if (text.includes('no_channel') || text.includes('no longer has this channel')) return 'The seller no longer has this channel open. It may already be settled; refresh the list, or close on chain.'
  if (text.includes('did not answer') || text.includes('not connected') || text.includes('could not be found') || text.includes('disconnected')) return 'The seller did not answer. Close on chain instead: it does not need the seller.'
  if (text.includes('not the live channel')) return 'The seller can only close the channel it is serving now, and this is an older one. Close it on chain instead: it does not need the seller.'
  if (text.includes('does not support cooperative close')) return 'This seller does not support a cooperative close. Close on chain instead.'
  return `${message} The channel is unchanged; close on chain instead.`
}

export type { Usdc }
