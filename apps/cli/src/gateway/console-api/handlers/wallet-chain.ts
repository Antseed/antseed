/**
 * Chain reads the gateway makes itself (buyer rewards, operator reads)
 * through the process's one rate-aware provider per chain, instead of a new
 * provider (and an endpoint-probing burst) per request. Balances are not
 * read here: they come from the buyer's cached `GET /_antseed/balances`.
 */
import { AntsContext, rewards, type AntsChainConfig, type RewardsView } from '@antseed/ants'
import { MULTICALL3_ADDRESS, multicallRead } from '@antseed/node/payments'
import { Contract, Interface, ZeroAddress, type AbstractProvider } from 'ethers'
import { sharedChainProvider, type ChainRpcProvider } from '../../../proxy/chain-rpc.js'
import { OPEN_STATUSES, type ChannelChainState } from './wallet-mapping.js'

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

const BLOCK_TIME = { target: MULTICALL3_ADDRESS, iface: new Interface(['function getCurrentBlockTimestamp() view returns (uint256)']), method: 'getCurrentBlockTimestamp' }

async function readChannelsAt(provider: AbstractProvider, address: string, channelIds: string[], states: Map<string, ChannelChainState>, exits = true): Promise<void> {
  // Between two reads of its block's time: where an RPC makes the batch split, one of them still shares the channel's
  // block (while three calls fit in one), so the earlier one is never later than that block.
  const results = await multicallRead(provider, [BLOCK_TIME, ...channelIds.flatMap((channelId) => [{
    target: address,
    iface: CHANNELS_READ_IFACE,
    method: 'channels',
    args: [channelId],
  }, BLOCK_TIME])], { chunkSize: channelIds.length * 2 + 1 })
  channelIds.forEach((channelId, index) => {
    const [before, result, after] = results.slice(index * 2, index * 2 + 3)
    if (!result) return
    states.set(channelId, {
      contract: exits ? address : null, deposit: result[2] as bigint, settled: result[3] as bigint, closeRequestedAt: result[7] as bigint, status: Number(result[8]),
      ...(before && after ? { blockTime: Math.min(Number(before[0]), Number(after[0])) } : {}),
    })
  })
}

/** Eighty channels at a time, four at once, so a part that is slow or fails holds up only its own. */
export async function inParts<T>(channels: T[], read: (part: T[]) => Promise<void>): Promise<void> {
  const parts = Array.from({ length: Math.ceil(channels.length / 80) }, (_, index) => channels.slice(index * 80, (index + 1) * 80))
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let part = parts.shift(); part; part = parts.shift()) await read(part)
  }))
}

type ChannelsChain = Pick<AntsChainConfig, 'evmChainId' | 'rpcUrl' | 'fallbackRpcUrls' | 'depositsContractAddress'>

/**
 * The channels contract the deposits contract accepts: only it can lock and release a wallet's funds, whatever
 * channels address is configured (a seller's facade, or one the registry replaced). Asked each time,
 * because the registry can name another. Throws when it cannot be read.
 */
export async function channelsContract(chain: ChannelsChain, provider: AbstractProvider = gatewayChainProvider(chain)): Promise<string> {
  const ask = async (target: string, method: string): Promise<string> => {
    const address = await new Contract(target, [`function ${method}() view returns (address)`], provider).getFunction(method)() as string
    if (address === ZeroAddress) throw new Error(`The deposits contract names no channels contract (${method} is not set).`)
    return address
  }
  const deposits = chain.depositsContractAddress ?? ''
  // The first deposits contracts have no registry and name the channels contract themselves.
  return ask(deposits, 'registry').then((registry) => ask(registry, 'channels'), () => ask(deposits, 'channelsContract'))
}

/** The sellers to look up by channel id: not a retired channel's, as nothing on a contract its seller names can return this wallet's funds. */
export function sellersInUse(rows: Array<{ channelId: string; seller: string; status: string }>): Map<string, string> {
  return new Map(rows.filter((row) => OPEN_STATUSES.has(row.status)).map((row) => [row.channelId, row.seller]))
}

/**
 * On-chain records for `channelIds` in one Multicall3 read; ids it could not
 * read are left out. A channel with no record on the contract in use may
 * live behind its seller's facade (`sellers`: channel id → seller address),
 * on the contract the facade names, as the desktop resolves it. When that
 * cannot be checked, the id is left out rather than reported as missing.
 * `contract` is null for one found there: the deposits contract takes no release
 * from it, so an exit there returns nothing.
 * `onRead` gets the records found on the contract in use before that lookup.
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
      const misses = new Map(facadeChannelIds.map((channelId) => [channelId, states.get(channelId)?.blockTime]))
      for (const channelId of facadeChannelIds) states.delete(channelId)
      await readChannelsAt(provider, underlying, facadeChannelIds, states, false).catch(() => undefined) // left out; the other sellers still count
      for (const channelId of facadeChannelIds) {
        const [first, second] = [misses.get(channelId), states.get(channelId)]
        // On neither contract: known only as of the earlier read, since the reserve could land on the first one after it.
        if (second?.status === 0) second.blockTime = first && second.blockTime && Math.min(first, second.blockTime)
      }
    }
  } catch {
    for (const channelIds of bySeller.values()) for (const channelId of channelIds) states.delete(channelId)
  }
  return states
}

/**
 * Marks the ended channels that a finalized block has ended too: the others can open again, when the block that ended
 * them is dropped. The channel itself does not say when it ended: `settledAt` is left as it was by a withdrawal and by a
 * close that settles nothing more. An RPC that cannot read that block marks none, so they are read again.
 */
export async function markFinal(chain: ChannelsChain, states: Map<string, ChannelChainState>, provider: AbstractProvider = gatewayChainProvider(chain)): Promise<Map<string, ChannelChainState>> {
  const ended = [...states].filter(([, state]) => state.status > 1 && state.contract)
  const results = await multicallRead(provider, ended.map(([channelId, state]) => ({ target: state.contract!, iface: CHANNELS_READ_IFACE, method: 'channels', args: [channelId] })),
    { blockTag: 'finalized', assumeDeployed: true }).catch(() => [])
  results.forEach((result, index) => { if (result && Number(result[8]) > 1) ended[index]![1].final = true })
  return states
}
