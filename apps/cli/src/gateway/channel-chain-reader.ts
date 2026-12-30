/**
 * What the chain says of a buyer's payment channels: which channels contract
 * the deposits accept, each channel's record there or on the contract its
 * seller names, and the block it was read at. For the console, the key API and
 * the buyer commands alike.
 */
import type { AntsChainConfig } from '@antseed/ants'
import { MULTICALL3_ADDRESS, multicallRead } from '@antseed/node/payments'
import { Contract, Interface, isError, ZeroAddress, type AbstractProvider } from 'ethers'
import { sharedChainProvider, type ChainRpcProvider } from '../proxy/chain-rpc.js'

/** The gateway process's provider for a chain (`ANTSEED_BASE_RPC_URL` is already applied by `resolveAntsChain`). */
export function gatewayChainProvider(chain: Pick<AntsChainConfig, 'evmChainId' | 'rpcUrl' | 'fallbackRpcUrls'>): ChainRpcProvider {
  return sharedChainProvider({ evmChainId: chain.evmChainId, rpcUrl: chain.rpcUrl, ...(chain.fallbackRpcUrls ? { fallbackRpcUrls: chain.fallbackRpcUrls } : {}) })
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

const CHANNELS_READ_IFACE = new Interface([
  'function channels(bytes32 channelId) view returns (address buyer, address seller, uint128 deposit, uint128 settled, bytes32 metadataHash, uint256 deadline, uint256 settledAt, uint256 closeRequestedAt, uint8 status)',
])

const SELLER_FACADE_IFACE = new Interface(['function channelsAddress() view returns (address)'])

const BLOCK_READ_IFACE = new Interface(['function getBlockNumber() view returns (uint256)'])

const BLOCK_TIME = { target: MULTICALL3_ADDRESS, iface: new Interface(['function getCurrentBlockTimestamp() view returns (uint256)']), method: 'getCurrentBlockTimestamp' }

/** Channels per read, and so per Multicall3 call. */
const PART = 80

const DEPOSITS_READ_IFACE = new Interface(['function getBuyerBalance(address buyer) view returns (uint256 available, uint256 reserved, uint256 lastActivity)'])

/** `wallet`: read what this buyer has in this deposits contract along with them (`ChannelChainState.balance`). */
async function readChannelsAt(provider: AbstractProvider, address: string, channelIds: string[], { blockTag = 'latest', wallet }: { blockTag?: string; wallet?: { deposits: string; buyer: string } } = {}): Promise<Map<string, ChannelChainState>> {
  const at = blockTag === 'latest' ? {} : { blockTag }
  const batched = await provider.getCode(MULTICALL3_ADDRESS) !== '0x'
  // Without Multicall3 the block's time is read first, so it is never later than the block a channel is read at.
  const time = batched ? undefined : await provider.getBlock(blockTag).then((block) => block?.timestamp, () => undefined)
  const clock = batched ? [BLOCK_TIME] : []
  // Only one call that answers for all of them says what the wallet had beside each: apart, they can see different blocks.
  const balance = wallet && batched ? [
    { target: wallet.deposits, iface: DEPOSITS_READ_IFACE, method: 'getBuyerBalance', args: [wallet.buyer] },
    { target: MULTICALL3_ADDRESS, iface: BLOCK_READ_IFACE, method: 'getBlockNumber' },
  ] : []
  // Between two reads of its block's time: where an RPC makes the batch split, one of them still shares the channel's
  // block (while three calls fit in one), so the earlier one is never later than that block.
  const calls = [...balance, ...clock, ...channelIds.flatMap((channelId) => [{
    target: address,
    iface: CHANNELS_READ_IFACE,
    method: 'channels',
    args: [channelId],
  }, ...clock])]
  const chunkSize = PART * 2 + 1 + balance.length
  let inOneCall = calls.length <= chunkSize
  const results = await multicallRead(provider, calls, { chunkSize, assumeDeployed: batched, onSplit: () => { inOneCall = false }, ...at })
  const beside = balance.length > 0 && inOneCall ? results[0]?.join(' ') : undefined
  const number = Number(results[1]?.[0])
  if (beside && blockTag === 'latest' && channelIds.some((_, index) => Number(results[balance.length + clock.length + index * (1 + clock.length)]?.[8]) === 1)) {
    // A block does not know its own hash, and another one after the same parent can have the same balance with other channels
    // open: read again by the hash, so that both come from the very block that is named.
    const pinned = async (): Promise<Map<string, ChannelChainState> | undefined> => {
      const own = await provider.getBlock(number)
      return own?.hash ? readChannelsAt(provider, address, channelIds, { blockTag: own.hash, wallet }) : undefined
    }
    const again = await pinned().catch(() => undefined)
    if (again) return again
  }
  const block = beside && blockTag !== 'latest' ? { number, hash: blockTag } : undefined
  const states = new Map<string, ChannelChainState>()
  channelIds.forEach((channelId, index) => {
    const position = balance.length + clock.length + index * (1 + clock.length)
    const result = results[position]
    if (!result) return
    const [before, after] = batched ? [results[position - 1]?.[0], results[position + 1]?.[0]] : [time, time]
    states.set(channelId, {
      contract: address, deposit: result[2] as bigint, settled: result[3] as bigint, closeRequestedAt: result[7] as bigint, status: Number(result[8]),
      ...(before && after ? { blockTime: Math.min(Number(before), Number(after)) } : {}),
      ...(beside ? { balance: beside, ...(block ? { block } : {}) } : {}),
    })
  })
  return states
}

export async function fourAtOnce<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  const left = [...items]
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let item = left.shift(); item !== undefined; item = left.shift()) await run(item)
  }))
}

export function toParts<T>(channels: T[]): T[][] {
  return Array.from({ length: Math.ceil(channels.length / PART) }, (_, index) => channels.slice(index * PART, (index + 1) * PART))
}

/** Eighty channels at a time, four at once, so a part that is slow or fails holds up only its own. */
export function inParts<T>(channels: T[], read: (part: T[]) => Promise<void>): Promise<void> {
  return fourAtOnce(toParts(channels), read)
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
  return ask(deposits, 'registry').then((registry) => ask(registry, 'channels'), (error: unknown) => {
    // The first deposits contracts have no registry and name the channels contract themselves.
    if (!hasNoSuchMethod(error)) throw error
    return ask(deposits, 'channelsContract')
  })
}

/** A contract without the method returns nothing or reverts without a reason. ethers calls an RPC's own error a revert too. */
function hasNoSuchMethod(error: unknown): boolean {
  if (isError(error, 'BAD_DATA')) return error.value === '0x'
  if (!isError(error, 'CALL_EXCEPTION')) return false
  const { message } = (error.info?.['error'] ?? {}) as { message?: unknown }
  return error.data === '0x' || ((error.data ?? null) === null && /^(?:execution )?reverted$/i.test(String(message ?? '').trim()))
}

/** Looked up once per chain object: whoever reads a history in parts passes the same one to each. */
const contractsInUse = new WeakMap<ChannelsChain, Promise<string>>()

function contractInUse(chain: ChannelsChain, provider: AbstractProvider): Promise<string> {
  let found = contractsInUse.get(chain)
  if (!found) {
    found = channelsContract(chain, provider)
    contractsInUse.set(chain, found)
    found.catch(() => contractsInUse.delete(chain))
  }
  return found
}

/** A contract its seller names can take as long as it likes to answer: the lookups of one read share this time. */
const SELLER_LOOKUPS_TIMEOUT_MS = 5_000

function sellerLookups(): <T>(lookup: () => Promise<T>) => Promise<T> {
  let over = false
  const end = new Promise<never>((_, reject) => {
    setTimeout(() => { over = true; reject(new Error('The sellers\' contracts did not answer in time.')) }, SELLER_LOOKUPS_TIMEOUT_MS).unref()
  })
  end.catch(() => {})
  return (lookup) => over ? end : Promise.race([end, lookup()])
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
 * from it, so an exit there returns nothing. Its `missed` says which one that is, and when it had no record.
 * `onRead` gets the records found on the contract in use before that lookup.
 * With `buyer`, those also say what that wallet had in the deposits then.
 */
export async function readChannelStates(
  chain: ChannelsChain,
  channelIds: string[],
  sellers: ReadonlyMap<string, string> = new Map(),
  provider: AbstractProvider = gatewayChainProvider(chain),
  onRead?: (found: Map<string, ChannelChainState>) => void,
  buyer?: string | null,
): Promise<Map<string, ChannelChainState>> {
  if (channelIds.length === 0) return new Map()
  const canonical = await contractInUse(chain, provider)
  const states = await readChannelsAt(provider, canonical, channelIds, buyer ? { wallet: { deposits: chain.depositsContractAddress!, buyer } } : {})
  onRead?.(new Map([...states].filter(([, state]) => state.status !== 0)))
  const bySeller = new Map<string, string[]>()
  for (const channelId of channelIds) {
    const seller = sellers.get(channelId)?.toLowerCase()
    if (states.get(channelId)?.status !== 0 || !seller || !/^0x[0-9a-f]{40}$/.test(seller)) continue
    bySeller.set(seller, [...(bySeller.get(seller) ?? []), channelId])
  }
  if (bySeller.size === 0) return states
  const facadeSellers = [...bySeller.keys()]
  const inTime = sellerLookups()
  // A seller that is not a facade reverts or returns nothing: null here.
  const probe = (some: string[]) => inTime(() => multicallRead(provider, some.map((seller) => ({ target: seller, iface: SELLER_FACADE_IFACE, method: 'channelsAddress' }))))
  const probes = await probe(facadeSellers).catch(() => undefined)
  await fourAtOnce([...facadeSellers.entries()], async ([index, seller]) => {
    // One seller's contract can make the lookup of all fail: each on its own then, and one that still fails is left out.
    const found = probes ? probes[index] : (await probe([seller]).catch(() => [undefined]))[0]
    if (found === undefined) for (const channelId of bySeller.get(seller)!) states.delete(channelId)
    const underlying = found?.[0]
    if (typeof underlying !== 'string' || underlying === ZeroAddress || underlying.toLowerCase() === canonical.toLowerCase()) return
    // The canonical miss says nothing for a facade's channel: only its own contract's answer counts.
    const facadeChannelIds = bySeller.get(seller)!
    const behind = await inTime(() => readChannelsAt(provider, underlying, facadeChannelIds)).catch(() => undefined) // left out; the other sellers still count
    for (const channelId of facadeChannelIds) {
      const [{ blockTime: missed }, state] = [states.get(channelId)!, behind?.get(channelId)]
      states.delete(channelId)
      // Known only as of the earlier read, whatever the seller's contract says: the reserve could land on the one in use after it.
      if (state) states.set(channelId, { ...state, contract: null, missed: { contract: canonical, blockTime: missed }, blockTime: missed && state.blockTime && Math.min(missed, state.blockTime) })
    }
  })
  return states
}

/** A list waits this long to hear whether its blocks are still in the chain. */
const IN_CHAIN_TIMEOUT_MS = 3_000

/**
 * The `balanceBeside` of these channels, or 'unknown' unless the blocks they were read at are still in the chain: one that
 * replaced such a block can have the same balance with more of it settled.
 */
export async function balanceInChain(resolveChain: () => Promise<ChannelsChain>, states: ReadonlyMap<string, ChannelChainState>): Promise<string | null> {
  const balance = balanceBeside(states)
  if (!balance || balance === 'unknown') return balance
  const blocks = new Map([...states.values()].filter(isInDeposits).map(({ block }) => [block?.hash, block?.number]))
  const inChain = async (): Promise<boolean> => {
    if (blocks.has(undefined)) return false
    const provider = gatewayChainProvider(await resolveChain())
    return (await Promise.all([...blocks].map(async ([hash, number]) => (await provider.getBlock(number!))?.hash === hash))).every(Boolean)
  }
  const late = new Promise<false>((resolve) => { setTimeout(() => resolve(false), IN_CHAIN_TIMEOUT_MS).unref() })
  return await Promise.race([inChain().catch(() => false), late]) ? balance : 'unknown'
}

/** An RPC that could not read a finalized block is not asked for one again until then. */
const finalizedRetryAt = new WeakMap<AbstractProvider, number>()
const FINALIZED_RETRY_MS = 10 * 60_000

/**
 * Marks the channels that a finalized block has as ended too, and says until when one had no record of the missing ones
 * (those it does have are left out):
 * the others can change back, when the block that changed them is dropped. The channel itself does not say when it ended:
 * `settledAt` is left as it was by a withdrawal and by a close that settles nothing more. An RPC that cannot read that
 * block marks none, so they are read again.
 */
export async function markFinal(chain: ChannelsChain, states: Map<string, ChannelChainState>, provider: AbstractProvider = gatewayChainProvider(chain)): Promise<Map<string, ChannelChainState>> {
  // One found on a contract only its seller names has no record on the one in use, which is the one that counts.
  const asked = [...states].flatMap(([channelId, state]) => {
    const contract = state.contract ?? state.missed?.contract
    return contract && (state.status !== 1 || state.missed) ? [{ channelId, state, contract, missed: missedAt(state) }] : []
  })
  if (asked.length === 0 || (finalizedRetryAt.get(provider) ?? 0) > Date.now()) return states
  try {
    const finalized = await readChannelsAt(provider, asked[0]!.contract, asked.map(({ channelId }) => channelId), { blockTag: 'finalized' })
    for (const { channelId, state, missed } of asked) {
      const then = finalized.get(channelId)
      if (state.status > 1 && !state.missed && then && then.status > 1) state.final = true
      if (missed && then?.status === 0 && then.blockTime) state.missingAt = then.blockTime
      // An older block has it, so the latest read came from a node that lags: left out, as not read.
      if ((state.status === 0 || state.missed) && then && then.status > 0) states.delete(channelId)
    }
  } catch (error) {
    // Every endpoint backing off says nothing about finalized blocks.
    if ((error as { code?: unknown }).code !== 'RPC_UNAVAILABLE') finalizedRetryAt.set(provider, Date.now() + FINALIZED_RETRY_MS)
  }
  return states
}
