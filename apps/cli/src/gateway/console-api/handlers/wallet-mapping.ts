/** Pure mapping from buyer-daemon and chain responses to the console's wallet shapes. */
import type { AntsChainConfig, RewardsView } from '@antseed/ants'
import { formatAntsExact } from '@antseed/ants'
import { getChainConfig } from '@antseed/node'
import { CHANNEL_CLOSE_GRACE_MS, type Channel, type ChainInfo, type DepositWatch, type Rewards, type Usdc, type Wallet } from '../types.js'

const USDC_DECIMALS = 6
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return null
}

function count(value: unknown): number | null {
  let numeric = Number.NaN
  if (typeof value === 'number') numeric = value
  else if (typeof value === 'string' && value !== '') numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null
}

/** USDC base units ("1500000") as a decimal string ("1.500000"); bigint-safe. */
export function baseUnitsToUsdc(value: unknown): Usdc {
  const raw = text(value)
  if (raw === null || !/^-?\d+$/.test(raw)) return '0.000000'
  const amount = BigInt(raw)
  const sign = amount < 0n ? '-' : ''
  const abs = amount < 0n ? -amount : amount
  const scale = 10n ** BigInt(USDC_DECIMALS)
  return `${sign}${abs / scale}.${(abs % scale).toString().padStart(USDC_DECIMALS, '0')}`
}

/** A decimal USDC string from the buyer, normalized to 6 decimals; numbers are accepted too. */
export function decimalUsdc(value: unknown): Usdc {
  const raw = text(value)?.trim() ?? ''
  if (!DECIMAL_RE.test(raw)) return '0.000000'
  const negative = raw.startsWith('-')
  const [whole, fraction = ''] = (negative ? raw.slice(1) : raw).split('.')
  return `${negative ? '-' : ''}${BigInt(whole!)}.${fraction.padEnd(USDC_DECIMALS, '0').slice(0, USDC_DECIMALS)}`
}

function optionalAddress(value: unknown): string | null {
  return typeof value === 'string' && ADDRESS_RE.test(value) && !/^0x0{40}$/.test(value) ? value : null
}

/** `GET /_antseed/balances` → the balance half of `Wallet`. */
export function mapBalances(body: unknown): Omit<Wallet, 'buyerIdentity' | 'deposit'> {
  const raw = record(body)
  const creditLimit = raw['creditLimit']
  return {
    address: typeof raw['address'] === 'string' ? raw['address'] : '',
    available: decimalUsdc(raw['available']),
    reserved: decimalUsdc(raw['reserved']),
    ...(typeof raw['lastActivityAt'] === 'number' ? { lastActivityAt: raw['lastActivityAt'] } : {}),
    walletUsdc: decimalUsdc(raw['walletUsdc']),
    creditLimit: creditLimit === null || creditLimit === undefined ? null : decimalUsdc(creditLimit),
    operator: optionalAddress(raw['operator']),
  }
}

/**
 * `GET /_antseed/deposits/status` → `DepositWatch` for one wallet. The buyer
 * exposes a single watcher (the default identity's); other wallets are
 * auto-swept by watchers it does not expose, so they read as `off` here.
 */
export function mapDepositWatch(body: unknown, walletAddress: string | null): DepositWatch {
  const raw = record(body)
  const status = raw['status'] && typeof raw['status'] === 'object' ? record(raw['status']) : null
  if (raw['watcher'] !== true || !status) {
    const reason = text(raw['reason'])
    return { mode: 'off', status: reason ?? 'unavailable', lastTxHash: null, event: null }
  }
  const watched = text(status['address'])
  if (!walletAddress || !watched || watched.toLowerCase() !== walletAddress.toLowerCase()) {
    return { mode: 'off', status: 'not-watched', lastTxHash: null, event: null }
  }
  const mode = status['mode'] === 'active' ? 'active' : status['mode'] === 'background' || status['mode'] === 'idle' ? 'background' : 'off'
  const lastEvent = status['lastEvent'] ? record(status['lastEvent']) : null
  const phase = lastEvent ? text(lastEvent['phase']) : null
  const label = status['sweepInFlight'] === true ? 'sweeping' : phase ?? (mode === 'off' ? 'stopped' : 'watching')
  return { mode, status: label, lastTxHash: lastEvent ? text(lastEvent['txHash']) : null, event: lastEvent ? mapDepositEvent(lastEvent) : null }
}

const DEPOSIT_PHASES = new Set(['received', 'sweeping', 'credited', 'deferred', 'error'])

function mapDepositEvent(raw: Record<string, unknown>): DepositWatch['event'] {
  const phase = text(raw['phase'])
  if (!phase || !DEPOSIT_PHASES.has(phase)) return null
  const amount = text(raw['amountBaseUnits'])
  return {
    seq: count(raw['seq']) ?? 0,
    phase: phase as NonNullable<DepositWatch['event']>['phase'],
    amount: amount === null ? null : baseUnitsToUsdc(amount),
    txHash: text(raw['txHash']),
    error: text(raw['error']),
    at: count(raw['at']) ?? 0,
  }
}

/** One row of `GET /_antseed/channels` → `Channel`; null for a row without an id. */
export function mapChannel(value: unknown): Channel | null {
  const raw = record(value)
  const channelId = text(raw['channelId']) ?? text(raw['sessionId'])
  if (!channelId) return null
  const status = text(raw['status']) || 'unknown'
  const reserved = text(raw['reserveCeiling']) ?? text(raw['onChainDeposit']) ?? '0'
  const spent = text(raw['cumulativeSigned']) ?? text(raw['latestCumulativeAmount']) ?? '0'
  const name = text(raw['sellerDisplayName'])?.trim()
  return {
    channelId,
    peerId: text(raw['peerId']) ?? text(raw['sellerPeerId']) ?? '',
    sellerName: name ? name : null,
    status,
    reserved: baseUnitsToUsdc(reserved),
    spent: baseUnitsToUsdc(spent),
    openedAt: count(raw['reservedAt']),
    // Only the live session can be closed by the seller; a buyer that predates `live` omits it.
    canCooperativeClose: raw['cooperativeCloseSupported'] === true && raw['live'] !== false && (status === 'active' || status === 'open'),
    closeRequestedAt: null,
    settled: null,
  }
}

/** A channel's on-chain record (AntseedChannels `channels(id)`); status 0 = no record, 1 active, 2 settled, 3 timed out. */
export interface ChannelChainState {
  status: number
  deposit: bigint
  settled: bigint
  closeRequestedAt: bigint
  /** The channels contract it was read on, or null when an exit there does not return the reserve (one only its seller names). */
  contract?: string | null
  /** With `contract` null: the channels contract in use, which had no record of it in the block of that time (absent when not known). */
  missed?: { contract: string; blockTime?: number }
  /** The time of the block it was read at, or a little before; absent when not known. */
  blockTime?: number
  /** Ended in a finalized block too, so no dropped block can open it again. */
  final?: true
  /** The time of a finalized block in which the contract in use has no record of it either. */
  missingAt?: number
  /** What its buyer had in the deposits when it was read: available, reserved and the time of the last change. Absent when not known. */
  balance?: string
  /** The block it and that balance were read at. Absent when not known. */
  block?: { number: number; hash: string }
}

/** A channel with one of these holds funds, and a buyer row with one is still in use. */
export const OPEN_STATUSES: ReadonlySet<string> = new Set(['active', 'open', 'closing', 'withdrawable'])

/**
 * The buyer's channel store can lag the chain (a seller-side settle or close
 * is not always observed), and its `reserveCeiling` falls back to the
 * configured per-channel maximum for a channel it has not touched since it
 * started. Where the chain answered, its status and locked deposit win.
 * Status 0 (no record yet, e.g. a reserve still landing) keeps the local row
 * until its reserve deadline passes: the reserve can no longer land then, so
 * the row is 'expired' and holds nothing. A row the buyer retired is listed as
 * open while the chain holds its reserve.
 */
export function applyChannelChainState(channel: Channel, state: ChannelChainState | undefined, nowSeconds: number, deadline: number | null = null): Channel {
  if (!state) return channel
  const retired = !OPEN_STATUSES.has(channel.status)
  if (state.status === 0) {
    // As ChannelStateReader's `landing`: no reserve can land after a block past the deadline. This clock only where no block time is known.
    return !retired && deadline !== null && deadline > 0 && (state.blockTime ?? nowSeconds) > deadline
      ? { ...channel, status: 'expired', reserved: '0.000000', canCooperativeClose: false }
      : channel
  }
  if (state.status === 1 && retired && state.deposit <= state.settled) return channel
  let status = retired ? 'active' : channel.status
  if (state.status === 2) status = 'settled'
  else if (state.status === 3) status = 'timedout'
  else if (state.closeRequestedAt > 0n) status = BigInt(nowSeconds) * 1000n < state.closeRequestedAt * 1000n + BigInt(CHANNEL_CLOSE_GRACE_MS) ? 'closing' : 'withdrawable'
  const open = state.status === 1
  return {
    ...channel,
    ...(state.contract !== undefined ? { contract: state.contract } : {}),
    status,
    reserved: open ? baseUnitsToUsdc(state.deposit) : '0.000000',
    canCooperativeClose: channel.canCooperativeClose && open && state.closeRequestedAt === 0n,
    closeRequestedAt: open && state.closeRequestedAt > 0n ? Number(state.closeRequestedAt) * 1000 : null,
    settled: baseUnitsToUsdc(state.settled),
  }
}

/** Open, with its reserve in the deposits: a contract only its seller names holds nothing there. */
export const isInDeposits = (state: ChannelChainState): boolean => state.status === 1 && state.contract !== null

/** The time of the block in which the contract in use had no record of it; undefined when it has one, or that is not known. */
export function missedAt(state: ChannelChainState): number | undefined {
  if (state.contract === null) return state.missed?.blockTime
  return state.status === 0 ? state.blockTime : undefined
}

/** The `available reserved lastActivityAt` (base units, unix seconds) that go with all these open channels; 'unknown' when they were not read beside the same balance, null without any. */
export function balanceBeside(states: ReadonlyMap<string, ChannelChainState>): string | null {
  const balances = new Set([...states.values()].filter(isInDeposits).map((state) => state.balance))
  const [balance] = balances
  if (balances.size === 0) return null
  return balances.size === 1 && balance ? balance : 'unknown'
}

/** The rows of a `GET /_antseed/channels` body, as the chain has them where `states` says. */
export function mapChannels(body: unknown, states: ReadonlyMap<string, ChannelChainState> = new Map(), nowSeconds = 0): Channel[] {
  const rows = record(body)['channels']
  return (Array.isArray(rows) ? rows : []).flatMap((row) => {
    const channel = mapChannel(row)
    return channel ? [applyChannelChainState(channel, states.get(channel.channelId), nowSeconds, count(record(row)['deadline']))] : []
  })
}

/** Buyer-side rewards only, like the desktop's VPR summary: usage rewards plus legacy buyer emissions, each claimable on its own. */
export function mapRewards(view: RewardsView & { legacyEpochs?: number[] }, address: string): Rewards {
  const legacyBuyer = BigInt(view.legacy.buyer || '0')
  const pending = BigInt(view.buyerUsage.total || '0') + legacyBuyer
  const legacyEpochs = view.legacyEpochs ?? []
  return {
    address,
    pendingAnts: formatAntsExact(pending),
    // Claimed amounts are not readable per epoch (a claimed epoch reads as 0 pending).
    claimedAnts: '0',
    epochs: view.buyerUsage.epochs.map((row) => ({ epoch: row.epoch, pendingAnts: formatAntsExact(row.amount || '0'), claimed: row.claimed === true })),
    legacy: legacyBuyer > 0n && view.legacy.contract && legacyEpochs.length > 0
      ? { pendingAnts: formatAntsExact(legacyBuyer), contract: view.legacy.contract, epochs: legacyEpochs }
      : null,
    operator: view.buyerUsage.operator,
  }
}

const EXPLORERS: Record<number, string> = {
  8453: 'https://basescan.org',
  84532: 'https://sepolia.basescan.org',
}

/**
 * `ChainInfo` for the browser. The RPC URL is the chain's public default,
 * never the operator's configured endpoint, which often embeds an API key
 * or reaches a private node; a chain without a known default gets none.
 */
export function chainInfo(chain: AntsChainConfig): ChainInfo {
  const contracts: Record<string, string> = {}
  for (const [key, value] of Object.entries(chain as unknown as Record<string, unknown>)) {
    if (!/Address$/.test(key) || typeof value !== 'string' || !ADDRESS_RE.test(value)) continue
    contracts[key.replace(/(Contract)?Address$/, '')] = value
  }
  let rpcUrl: string | null = null
  try {
    const defaults = getChainConfig(chain.chainId)
    if (defaults.evmChainId === chain.evmChainId) rpcUrl = defaults.rpcUrl
  } catch {
    // Unknown chain id: no public default to offer.
  }
  return {
    chainId: chain.evmChainId,
    name: chain.chainId,
    rpcUrl,
    explorerUrl: EXPLORERS[chain.evmChainId] ?? null,
    contracts,
  }
}
