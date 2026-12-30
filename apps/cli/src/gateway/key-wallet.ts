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
import { ChannelStateReader, type ReadStates } from './channel-states.js'
import { gatewayChainProvider, isInDeposits, missedAt, OPEN_STATUSES, type ChannelChainState } from './channel-chain-reader.js'
import { createRewardsReader, REWARDS_TTL_MS } from './console-api/handlers/wallet-chain.js'
import { baseUnitsToUsdc, mapBalances, record } from './console-api/handlers/wallet-mapping.js'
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
 * Signed but not yet settled, in base units, that can still be charged from
 * these deposits: on the open channels, as the console counts them. The chain
 * wins where it was read. A channel it calls ended holds nothing; one the
 * buyer retired counts while it is held open; and one the contract in use has
 * no record of counts until no reserve for it can land, whatever a contract
 * only its seller names says. A channel still in use that couldn't be read
 * counts with the buyer's own settled amount (often none), which overstates
 * what is pending, so the balance shown errs low, never high.
 */
export function pendingSpend(channelsBody: unknown, states: ReadonlyMap<string, ChannelChainState>): bigint {
  let total = 0n
  for (const row of channelRows(channelsBody)) {
    const state = states.get(text(row['channelId']))
    const held = state && isInDeposits(state) ? state : undefined
    if (isRetired(row)) {
      if (!held || held.deposit <= held.settled) continue
    } else if (state && !held) {
      const deadline = Number(row['deadline'] ?? 0)
      if ((state.status > 1 && state.contract !== null) || (deadline > 0 && (missedAt(state) ?? 0) > deadline)) continue
    }
    const signed = baseUnits(row['cumulativeSigned'])
    // Once a close is requested the reserve cannot be raised, so no more than it can be charged.
    const chargeable = held && held.closeRequestedAt > 0n && signed > held.deposit ? held.deposit : signed
    const settled = held ? held.settled : baseUnits(row['settledAmount'])
    if (chargeable > settled) total += chargeable - settled
  }
  return total
}

const channelRows = (channelsBody: unknown): Array<Record<string, unknown>> => {
  const rows = record(channelsBody)['channels']
  return Array.isArray(rows) ? rows.map(record) : []
}

/** The buyer no longer uses it, though the chain can still hold it open. */
const isRetired = (row: Record<string, unknown>): boolean => !OPEN_STATUSES.has(text(row['status']))

export interface KeyWalletReaderOptions {
  buyerPort: number
  secret: string
  configPath: string
  /** Retail prices; the CLI's comparable-prices source. */
  fetchRetailPrices: () => Promise<RetailPriceMap | null>
  /** Seams for tests. */
  resolveChain?: () => Promise<AntsChainConfig>
  readStates?: ReadStates
  readRewards?: ReturnType<typeof createRewardsReader>
  transfersEnabled?: (chain: AntsChainConfig) => Promise<boolean>
  now?: () => number
}

export function createKeyWalletReader(options: KeyWalletReaderOptions) {
  const now = options.now ?? Date.now
  const resolveChain = options.resolveChain ?? (() => resolveAntsChain(options.configPath))
  const channelStates = new ChannelStateReader(options.readStates, now)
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

  return {
    /** The wallet's deposits; null when the buyer can't say. */
    async balance(identity: string, { fresh = false }: { fresh?: boolean } = {}): Promise<KeyWalletBalance | null> {
      const body = await buyerJson(`/_antseed/balances${fresh ? '?fresh=1' : ''}`, identity)
      if (!body) return null
      const balances = mapBalances(body)
      // Retired rows too: the chain can still hold their reserves, and the sellers can still settle what was signed.
      const channels = await buyerJson('/_antseed/channels?all=1', identity).catch(() => null)
      let pending: bigint
      let pendingStale = false
      if (channels) {
        const { states } = await channelStates.read(channels, resolveChain)
        pending = pendingSpend(channels, states)
        // What a retired channel holds is not guessed, so it may be missing here.
        pendingStale = channelRows(channels).some((row) => isRetired(row) && !states.has(text(row['channelId'])))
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
        stale: raw['stale'] === true || pendingStale,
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
