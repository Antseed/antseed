/**
 * Chain reads the gateway makes itself (buyer rewards, operator reads)
 * through the process's one rate-aware provider per chain, instead of a new
 * provider (and an endpoint-probing burst) per request. Balances are not
 * read here: they come from the buyer's cached `GET /_antseed/balances`.
 */
import { AntsContext, rewards, type AntsChainConfig, type RewardsView } from '@antseed/ants'
import { ChannelsClient, multicallRead } from '@antseed/node/payments'
import { Interface, ZeroAddress, type AbstractProvider } from 'ethers'
import { sharedChainProvider, type ChainRpcProvider } from '../../../proxy/chain-rpc.js'
import type { ChannelChainState } from './wallet-mapping.js'

/** Rewards move once per epoch; five minutes keeps a page refresh from re-reading them. */
export const REWARDS_TTL_MS = 5 * 60_000

/** The gateway process's provider for a chain (`ANTSEED_BASE_RPC_URL` is already applied by `resolveAntsChain`). */
export function gatewayChainProvider(chain: Pick<AntsChainConfig, 'evmChainId' | 'rpcUrl' | 'fallbackRpcUrls'>): ChainRpcProvider {
  return sharedChainProvider({ evmChainId: chain.evmChainId, rpcUrl: chain.rpcUrl, ...(chain.fallbackRpcUrls ? { fallbackRpcUrls: chain.fallbackRpcUrls } : {}) })
}

/**
 * An ANTS read context on the shared provider. It skips `selectRpc`'s
 * probing burst (eight `eth_call`s per endpoint): the shared provider already
 * moves off an endpoint that throttles.
 */
class SharedAntsContext extends AntsContext {
  override selectRpc(): Promise<void> {
    return Promise.resolve()
  }

  override provider(): ReturnType<AntsContext['provider']> {
    return gatewayChainProvider(this.chain) as unknown as ReturnType<AntsContext['provider']>
  }
}

/**
 * Buyer rewards for one address, read-only (no signer, the zero address as
 * the connected wallet). One context per chain is kept, so the protocol
 * stack (registry pointers, epoch config) is resolved once per TTL rather
 * than per request; reads run one at a time because the context carries the
 * buyer address.
 */
export function createRewardsReader(): (chain: AntsChainConfig, address: string) => Promise<RewardsView & { legacyEpochs: number[] }> {
  const contexts = new Map<string, SharedAntsContext>()
  let queue: Promise<unknown> = Promise.resolve()
  return (chain, address) => {
    const key = `${chain.evmChainId}|${chain.rpcUrl}|${chain.registryContractAddress ?? ''}`
    let context = contexts.get(key)
    if (!context) {
      context = new SharedAntsContext({ chain, address: ZeroAddress, buyerAddress: address, stackTtlMs: REWARDS_TTL_MS })
      contexts.set(key, context)
    }
    const ctx = context
    const run = queue.then(async () => {
      ctx.buyerAddress = address
      const view = await rewards(ctx)
      // The epochs a legacy buyer claim may name (finalized, before the current program took over).
      const legacyEpochs = BigInt(view.legacy.buyer || '0') > 0n ? (await ctx.claimableEpochs()).legacy : []
      return { ...view, legacyEpochs }
    })
    queue = run.catch(() => {})
    return run
  }
}

const CHANNELS_READ_IFACE = new Interface([
  'function channels(bytes32 channelId) view returns (address buyer, address seller, uint128 deposit, uint128 settled, bytes32 metadataHash, uint256 deadline, uint256 settledAt, uint256 closeRequestedAt, uint8 status)',
])

const SELLER_FACADE_IFACE = new Interface(['function channelsAddress() view returns (address)'])

async function readChannelsAt(provider: AbstractProvider, address: string, channelIds: string[], states: Map<string, ChannelChainState>): Promise<void> {
  const results = await multicallRead(provider, channelIds.map((channelId) => ({
    target: address,
    iface: CHANNELS_READ_IFACE,
    method: 'channels',
    args: [channelId],
  })))
  results.forEach((result, index) => {
    if (!result) return
    states.set(channelIds[index]!, { deposit: result[2] as bigint, settled: result[3] as bigint, closeRequestedAt: result[7] as bigint, status: Number(result[8]) })
  })
}

/** Eighty channels at a time, four at once, so a part that is slow or fails holds up only its own. */
export async function inParts<T>(channels: T[], read: (part: T[]) => Promise<void>): Promise<void> {
  const parts = Array.from({ length: Math.ceil(channels.length / 80) }, (_, index) => channels.slice(index * 80, (index + 1) * 80))
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let part = parts.shift(); part; part = parts.shift()) await read(part)
  }))
}

type ChannelsChain = Pick<AntsChainConfig, 'evmChainId' | 'rpcUrl' | 'fallbackRpcUrls' | 'channelsContractAddress'>
const channelsClients = new Map<string, ChannelsClient>()

/**
 * `chain` with the contract that holds the channels, for a buyer's reads and exits: the configured one can be a
 * seller's facade, which names it. While that cannot be looked up it stays the configured one with `channelsPending`,
 * and the next call asks again.
 */
export async function withChannelsContract<T extends ChannelsChain>(chain: T, provider: AbstractProvider = gatewayChainProvider(chain)): Promise<T & { channelsPending?: true }> {
  const contractAddress = chain.channelsContractAddress
  if (!contractAddress) return chain
  const key = `${chain.evmChainId}:${contractAddress}`
  const client = (channelsClients.get(key) ?? new ChannelsClient({ rpcUrl: chain.rpcUrl, contractAddress, evmChainId: chain.evmChainId })).withProvider(provider)
  channelsClients.set(key, client)
  const channelsContractAddress = await client.readAddress
  return { ...chain, channelsContractAddress, ...(client.confirmedReadAddress ? {} : { channelsPending: true }) }
}

/**
 * On-chain records for `channelIds` in one Multicall3 read; ids it could not
 * read are left out. A channel with no record on the configured contract may
 * live behind its seller's facade (`sellers`: channel id → seller address),
 * on the contract the facade names, as the desktop resolves it. When that
 * cannot be checked, the id is left out rather than reported as missing.
 * `onRead` gets the records found on the configured contract before that lookup.
 */
export async function readChannelStates(
  chain: ChannelsChain,
  channelIds: string[],
  sellers: ReadonlyMap<string, string> = new Map(),
  provider: AbstractProvider = gatewayChainProvider(chain),
  onRead?: (found: Map<string, ChannelChainState>) => void,
): Promise<Map<string, ChannelChainState>> {
  const states = new Map<string, ChannelChainState>()
  if (channelIds.length === 0) return states
  const canonical = (await withChannelsContract(chain, provider)).channelsContractAddress
  if (!canonical) return states
  await readChannelsAt(provider, canonical, channelIds, states)
  onRead?.(new Map([...states].filter(([, state]) => state.status !== 0)))
  const bySeller = new Map<string, string[]>()
  for (const channelId of channelIds) {
    const seller = sellers.get(channelId)?.toLowerCase()
    if (states.get(channelId)?.status !== 0 || !seller || !/^0x[0-9a-f]{40}$/.test(seller)) continue
    bySeller.set(seller, [...(bySeller.get(seller) ?? []), channelId])
  }
  if (bySeller.size === 0) return states
  const facadeSellers = [...bySeller.keys()]
  try {
    // A seller that is not a facade reverts or returns nothing: null here.
    const probes = await multicallRead(provider, facadeSellers.map((seller) => ({ target: seller, iface: SELLER_FACADE_IFACE, method: 'channelsAddress' })))
    for (const [index, seller] of facadeSellers.entries()) {
      const underlying = probes[index]?.[0]
      if (typeof underlying !== 'string' || underlying === ZeroAddress || underlying.toLowerCase() === canonical.toLowerCase()) continue
      // The canonical miss says nothing for a facade's channel: only its own contract's answer counts.
      const facadeChannelIds = bySeller.get(seller)!
      for (const channelId of facadeChannelIds) states.delete(channelId)
      await readChannelsAt(provider, underlying, facadeChannelIds, states).catch(() => undefined) // left out; the other sellers still count
    }
  } catch {
    for (const channelIds of bySeller.values()) for (const channelId of channelIds) states.delete(channelId)
  }
  return states
}
