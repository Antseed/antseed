/**
 * Chain reads the gateway makes itself (buyer rewards, operator reads)
 * through the process's one rate-aware provider per chain, instead of a new
 * provider (and an endpoint-probing burst) per request. Balances are not
 * read here: they come from the buyer's cached `GET /_antseed/balances`.
 */
import { AntsContext, rewards, type AntsChainConfig, type RewardsView } from '@antseed/ants'
import { ChannelsClient, MULTICALL3_ADDRESS, multicallRead, RegistryClient } from '@antseed/node/payments'
import { Interface, isError, ZeroAddress, type AbstractProvider } from 'ethers'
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

const BLOCK_TIME_IFACE = new Interface(['function getCurrentBlockTimestamp() view returns (uint256)'])

const SELLER_FACADE_IFACE = new Interface(['function channelsAddress() view returns (address)'])

async function readChannelsAt(provider: AbstractProvider, address: string, channelIds: string[], states: Map<string, ChannelChainState>, exits = true): Promise<void> {
  // The block's time comes with the channels, in the same call.
  const [block, ...results] = await multicallRead(provider, [{ target: MULTICALL3_ADDRESS, iface: BLOCK_TIME_IFACE, method: 'getCurrentBlockTimestamp' }, ...channelIds.map((channelId) => ({
    target: address,
    iface: CHANNELS_READ_IFACE,
    method: 'channels',
    args: [channelId],
  }))], { chunkSize: 81 })
  results.forEach((result, index) => {
    if (!result) return
    states.set(channelIds[index]!, { ...(exits ? { contract: address } : {}), deposit: result[2] as bigint, settled: result[3] as bigint, closeRequestedAt: result[7] as bigint, status: Number(result[8]), ...(block ? { blockTime: Number(block[0]) } : {}) })
  })
}

/** Eighty channels at a time, four at once, so a part that is slow or fails holds up only its own. */
export async function inParts<T>(channels: T[], read: (part: T[]) => Promise<void>): Promise<void> {
  const parts = Array.from({ length: Math.ceil(channels.length / 80) }, (_, index) => channels.slice(index * 80, (index + 1) * 80))
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let part = parts.shift(); part; part = parts.shift()) await read(part)
  }))
}

type ChannelsChain = Pick<AntsChainConfig, 'evmChainId' | 'rpcUrl' | 'fallbackRpcUrls' | 'channelsContractAddress' | 'registryContractAddress'>
/** What a facade or the registry names can change, so it is looked up again after this. */
const CHANNELS_CONTRACT_TTL_MS = 10 * 60_000
const channelsClients = new Map<string, { client: ChannelsClient; until: number }>()
const registeredContracts = new Map<string, { address: string | undefined; until: number }>()

/**
 * The contract that holds the channels: the configured one can be a seller's facade, which names it. While that
 * cannot be looked up it stays the configured one, and the next call asks again.
 */
async function channelsContract(chain: ChannelsChain, provider: AbstractProvider): Promise<string | undefined> {
  const contractAddress = chain.channelsContractAddress
  if (!contractAddress) return undefined
  const key = `${chain.evmChainId}:${contractAddress}`
  let known = channelsClients.get(key)
  if (!known || known.until <= Date.now()) {
    known = { client: new ChannelsClient({ rpcUrl: chain.rpcUrl, contractAddress, evmChainId: chain.evmChainId }), until: Date.now() + CHANNELS_CONTRACT_TTL_MS }
    channelsClients.set(key, known)
  }
  return known.client.withProvider(provider).readAddress
}

/**
 * The channels contract the registry names: the only one the deposits contract lets lock and release a wallet's
 * funds. Undefined without a registry; throws when it cannot be read.
 */
export async function registeredChannels(chain: ChannelsChain, provider: AbstractProvider = gatewayChainProvider(chain)): Promise<string | undefined> {
  const contractAddress = chain.registryContractAddress
  if (!contractAddress) return undefined
  const key = `${chain.evmChainId}:${contractAddress}`
  const known = registeredContracts.get(key)
  if (known && known.until > Date.now()) return known.address
  const address = await new RegistryClient({ rpcUrl: chain.rpcUrl, contractAddress, evmChainId: chain.evmChainId }).withProvider(provider).channels().catch((err: unknown) => {
    if (isError(err, 'BAD_DATA') || isError(err, 'CALL_EXCEPTION')) return undefined
    throw err
  })
  registeredContracts.set(key, { address, until: Date.now() + CHANNELS_CONTRACT_TTL_MS })
  return address
}

/**
 * On-chain records for `channelIds` in one Multicall3 read; ids it could not
 * read are left out. A channel with no record on the configured contract may
 * be on the one the registry names, if that has moved on. Otherwise it may
 * live behind its seller's facade (`sellers`: channel id → seller address),
 * on the contract the facade names, as the desktop resolves it. When that
 * cannot be checked, the id is left out rather than reported as missing.
 * No `contract` for one found there: the deposits contract takes no release
 * from it, so an exit there returns nothing.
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
  const canonical = await channelsContract(chain, provider)
  if (!canonical) return states
  await readChannelsAt(provider, canonical, channelIds, states)
  onRead?.(new Map([...states].filter(([, state]) => state.status !== 0)))
  const missing = channelIds.filter((channelId) => states.get(channelId)?.status === 0)
  try {
    const registered = missing.length > 0 ? await registeredChannels(chain, provider) : undefined
    if (registered && registered.toLowerCase() !== canonical.toLowerCase()) await readChannelsAt(provider, registered, missing, states)
  } catch {
    for (const channelId of missing) states.delete(channelId)
  }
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
      await readChannelsAt(provider, underlying, facadeChannelIds, states, false).catch(() => undefined) // left out; the other sellers still count
    }
  } catch {
    for (const channelIds of bySeller.values()) for (const channelId of channelIds) states.delete(channelId)
  }
  return states
}
