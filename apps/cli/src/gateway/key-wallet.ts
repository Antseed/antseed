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
import { baseUnitsToUsdc, mapBalances, OPEN_STATUSES, record, type ChannelChainState } from './console-api/handlers/wallet-mapping.js'
import type { KeyRewards, KeyWalletBalance } from './server.js'

/** The buyer's whole channel list is read for its retired rows at most this often. */
const ALL_CHANNELS_TTL_MS = 30_000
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
 * the balance shown errs low, never high.
 */
export function pendingSpend(channelsBody: unknown, states: ReadonlyMap<string, ChannelChainState>): bigint {
  let total = 0n
  for (const row of rowsOf(channelsBody)) {
    const inUse = OPEN_STATUSES.has(text(row['status']))
    const state = states.get(text(row['channelId']))
    if (state ? state.status !== 1 : !inUse) continue
    let signed = baseUnits(row['cumulativeSigned'])
    if (state && !inUse && signed > state.deposit) signed = state.deposit
    const settled = state ? state.settled : baseUnits(row['settledAmount'])
    if (signed > settled) total += signed - settled
  }
  return total
}

const rowsOf = (body: unknown): Array<Record<string, unknown>> => {
  const rows = record(body)['channels']
  return Array.isArray(rows) ? rows.map(record) : []
}

/** The rows of `all` the buyer does not list as in use now (`live`), whatever status `all` was read with. */
function retiredRows(live: unknown, all: unknown): Array<Record<string, unknown>> {
  const inUse = new Set(rowsOf(live).map((row) => text(row['channelId'])))
  return rowsOf(all).filter((row) => !inUse.has(text(row['channelId']))).map((row) => ({ ...row, status: 'retired' }))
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
  let prices: { at: number; value: RetailPriceMap | null } | null = null

  async function buyerJson(path: string, identity: string): Promise<unknown | null> {
    const response = await buyerFetch({ buyerPort: options.buyerPort, secret: options.secret, timeoutMs: 3_000 }, path, { identity })
    return response.ok ? response.json() : null
  }

  /** Every row the buyer keeps, from the cache; `stale` when it could not be read again. */
  async function allChannels(identity: string): Promise<{ body: unknown; stale: boolean }> {
    try {
      const read = await cache.read(`channels:${identity}`, { ttlMs: ALL_CHANNELS_TTL_MS }, async () => {
        const body = await buyerJson('/_antseed/channels?all=1', identity)
        if (!body) throw new Error('The buyer did not list its channels.')
        return body
      })
      return { body: read.value, stale: read.stale }
    } catch {
      return { body: null, stale: true }
    }
  }

  return {
    /** The wallet's deposits; null when the buyer can't say. */
    async balance(identity: string, { fresh = false }: { fresh?: boolean } = {}): Promise<KeyWalletBalance | null> {
      const body = await buyerJson(`/_antseed/balances${fresh ? '?fresh=1' : ''}`, identity)
      if (!body) return null
      const balances = mapBalances(body)
      const [channels, all] = await Promise.all([buyerJson('/_antseed/channels', identity).catch(() => null), allChannels(identity)])
      let pending: bigint
      let pendingStale = false
      if (channels) {
        const merged = { channels: [...rowsOf(channels), ...retiredRows(channels, all.body)] }
        const { states, confirmed } = await channelStates.read(merged, resolveChain)
        pending = pendingSpend(merged, states)
        pendingStale = !confirmed || all.stale
        lastPending.set(identity, pending)
      } else {
        const last = lastPending.get(identity)
        // Never read: what this wallet has signed away is unknown, so its balance is too.
        if (last === undefined) return null
        pending = last
        pendingStale = true
      }
      const raw = record(body)
      return {
        available: balances.available,
        reserved: balances.reserved,
        pending: baseUnitsToUsdc(pending),
        // The buyer sends null for a read that failed; mapBalances would make it zero.
        wallet: raw['walletUsdc'] === null || raw['walletUsdc'] === undefined ? null : balances.walletUsdc,
        creditLimit: balances.creditLimit,
        operator: balances.operator,
        stale: raw['stale'] === true,
        pendingStale,
      }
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
