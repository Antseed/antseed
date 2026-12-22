/**
 * What `GET /v1/key`, `/v1/key/rewards` and `/v1/key/savings` report about
 * the wallet paying for a key: its deposits (from the buyer's cached
 * balances, with what open channels hold signed but unsettled), its buyer
 * rewards on the gateway's chain, and retail prices for the savings. Every
 * app on a key, Antseed Desktop included, reads these here rather than from
 * the chain or a buyer of its own.
 */
import { formatAntsExact, resolveAntsChain, type AntsChainConfig } from '@antseed/ants'
import { Contract } from 'ethers'
import type { RetailPriceMap } from '@antseed/node/retail-prices'
import { ChainReadCache } from '../proxy/chain-read-cache.js'
import { buyerFetch } from './buyer-control.js'
import { ChannelStateReader, sharedChannelStates } from './channel-states.js'
import { createRewardsReader, gatewayChainProvider, REWARDS_TTL_MS } from './console-api/handlers/wallet-chain.js'
import { baseUnitsToUsdc, CLOSED_STATUSES, mapBalances, OPEN_STATUSES, record, type ChannelChainState } from './console-api/handlers/wallet-mapping.js'
import type { KeyRewards, KeyWalletBalance } from './server.js'

const PRICES_TTL_MS = 10 * 60_000
const PRICES_RETRY_MS = 60_000

const text = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '')

function baseUnits(value: unknown): bigint {
  try {
    return /^\d+$/.test(text(value)) ? BigInt(text(value)) : 0n
  } catch {
    return 0n
  }
}

/**
 * Signed but not yet settled on the buyer's open channels, in base units. A
 * channel the buyer gave up on counts while the chain holds it open, up to its
 * deposit: nothing more is signed on it.
 * The chain's settled amount wins where it was read; a channel the chain
 * calls closed holds nothing. Where it couldn't be read the buyer's own
 * settled amount (often none) is used, which overstates what is pending, so
 * the balance shown errs low, never high. `unread` remembers the channels
 * counted that way, so one retired before the chain answers still counts.
 */
export function pendingSpend(channelsBody: unknown, states: ReadonlyMap<string, ChannelChainState>, unread: Set<string> = new Set()): bigint {
  const rows = record(channelsBody)['channels']
  if (!Array.isArray(rows)) return 0n
  let total = 0n
  for (const raw of rows) {
    const row = record(raw)
    const id = text(row['channelId'])
    const inUse = OPEN_STATUSES.has(text(row['status']))
    const state = states.get(id)
    if (!state && inUse) unread.add(id)
    if (state ? state.status !== 1 : !unread.has(id) || CLOSED_STATUSES.has(text(row['status']))) continue
    let signed = baseUnits(row['cumulativeSigned'])
    if (state && !inUse && signed > state.deposit) signed = state.deposit
    const settled = state ? state.settled : baseUnits(row['settledAmount'])
    if (signed > settled) total += signed - settled
  }
  return total
}

export interface KeyWalletReaderOptions {
  buyerPort: number
  secret: string
  configPath: string
  /** Retail prices; the CLI's comparable-prices source. */
  fetchRetailPrices: () => Promise<RetailPriceMap | null>
  /** Seams for tests. */
  resolveChain?: () => Promise<AntsChainConfig>
  readStates?: (chain: AntsChainConfig, ids: string[], sellers: ReadonlyMap<string, string>) => Promise<Map<string, ChannelChainState>>
  readRewards?: ReturnType<typeof createRewardsReader>
  transfersEnabled?: (chain: AntsChainConfig) => Promise<boolean>
  now?: () => number
}

export function createKeyWalletReader(options: KeyWalletReaderOptions) {
  const now = options.now ?? Date.now
  const resolveChain = options.resolveChain ?? (() => resolveAntsChain(options.configPath))
  const channelStates = options.readStates ? new ChannelStateReader(options.readStates, now) : sharedChannelStates
  const readRewards = options.readRewards ?? createRewardsReader()
  const transfersEnabled = options.transfersEnabled ?? (async (chain: AntsChainConfig) => {
    if (!chain.antsTokenAddress) return false
    const token = new Contract(chain.antsTokenAddress, ['function transfersEnabled() view returns (bool)'], gatewayChainProvider(chain) as never)
    return Boolean(await token.getFunction('transfersEnabled')())
  })
  const cache = new ChainReadCache({ now, errorRetryMs: 30_000 })
  // The last pending spend read per buyer identity, served (as stale) when a
  // channel read fails: zero would count signed spend as still owned.
  const lastPending = new Map<string, bigint>()
  const unread = new Set<string>()
  let prices: { at: number; value: RetailPriceMap | null } | null = null

  async function buyerJson(path: string, identity: string): Promise<unknown | null> {
    const response = await buyerFetch({ buyerPort: options.buyerPort, secret: options.secret, timeoutMs: 3_000 }, path, { identity })
    return response.ok ? response.json() : null
  }

  /** The wallet's deposits alone, which alerts go by: neither its channels nor the chain can hold them up. */
  async function deposits(identity: string, fresh = false): Promise<Omit<KeyWalletBalance, 'pending'> | null> {
    const body = await buyerJson(`/_antseed/balances${fresh ? '?fresh=1' : ''}`, identity)
    if (!body) return null
    const { available, reserved, walletUsdc, creditLimit, operator } = mapBalances(body)
    const raw = record(body)
    // The buyer sends null for a wallet read that failed; mapBalances would make it zero.
    return { available, reserved, wallet: (raw['walletUsdc'] ?? null) === null ? null : walletUsdc, creditLimit, operator, stale: raw['stale'] === true }
  }

  return {
    deposits,

    /** The wallet's deposits with what its channels hold signed but unsettled; null when the buyer can't say. */
    async balance(identity: string, { fresh = false }: { fresh?: boolean } = {}): Promise<KeyWalletBalance | null> {
      const balance = await deposits(identity, fresh)
      if (!balance) return null
      // Retired rows too: the chain can still hold what they signed.
      const channels = await buyerJson('/_antseed/channels?all=1', identity).catch(() => null)
      let pending = lastPending.get(identity)
      let pendingStale = true
      if (channels) {
        const { states, confirmed } = await channelStates.read(channels, resolveChain)
        pending = pendingSpend(channels, states, unread)
        pendingStale = !confirmed
        lastPending.set(identity, pending)
      }
      // Never read: what this wallet has signed away is unknown, so its balance is too.
      if (pending === undefined) return null
      return { ...balance, pending: baseUnitsToUsdc(pending), stale: balance.stale || pendingStale }
    },

    /** Buyer rewards for an address on the gateway's chain, cached five minutes. */
    async rewards(address: string): Promise<KeyRewards> {
      const read = await cache.read(`rewards:${address.toLowerCase()}`, { ttlMs: REWARDS_TTL_MS, staleWhileRevalidateMs: REWARDS_TTL_MS }, async () => {
        const chain = await resolveChain()
        if (!chain.emissionsContractAddress && !chain.usageRewardsAddress) {
          return { available: false, pendingAnts: '0', currentEpoch: null, transfersEnabled: false }
        }
        const [view, transfers] = await Promise.all([readRewards(chain, address), transfersEnabled(chain).catch(() => false)])
        return {
          available: true,
          pendingAnts: formatAntsExact(BigInt(view.buyerUsage.total || '0') + BigInt(view.legacy.buyer || '0')),
          currentEpoch: view.currentEpoch ?? null,
          transfersEnabled: transfers,
        }
      })
      return read.value
    },

    /** Retail prices, kept ten minutes (a failed read is retried after one). */
    async retailPrices(): Promise<RetailPriceMap | null> {
      const age = prices ? now() - prices.at : Infinity
      if (prices && age < (prices.value ? PRICES_TTL_MS : PRICES_RETRY_MS)) return prices.value
      const value = await options.fetchRetailPrices().catch(() => null)
      // A refresh that fails keeps the last good prices.
      prices = { at: now(), value: value ?? prices?.value ?? null }
      return prices.value
    },
  }
}
