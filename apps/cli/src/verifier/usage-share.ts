import { AbiCoder, Contract, EventLog, getAddress, type Provider } from 'ethers'
import { decodeSpendingAuthMetadata, queryInBlockChunks } from '@antseed/node/payments'

/**
 * Settled volume per seller and service, read from the SpendingAuth metadata each `ChannelSettled`
 * carries. It is the usage-share input of the excessive-price check.
 *
 * Two hashes name a service and they are not the same:
 * - SpendingAuth metadata uses `keccak256(serviceId.trim())`, case-sensitive (`getServiceMetadataId`).
 * - KBF and the billing audits use `keccak256(lowercase(serviceId.trim()))` (`serviceHash`).
 */

/** v3 metadata (images counted, no video counters): 5 head words, then 7-field service tuples. */
const SERVICE_TUPLE_V3 =
  'tuple(bytes32 serviceId,uint256 cumulativeAmount,uint256 cumulativeInputTokens,uint256 cumulativeCachedInputTokens,uint256 cumulativeOutputTokens,uint256 cumulativeRequestCount,uint256 cumulativeOutputImages)[]'

export interface SettledServiceAmount {
  /** Metadata service id: `keccak256(serviceId.trim())`, case-sensitive. */
  serviceId: string
  /** Cumulative amount attributed to the service on this channel (USDC base units). */
  cumulativeAmount: bigint
}

/**
 * Per-service cumulative amounts from `ChannelSettled.metadata`, for metadata versions 3, 4 and 5.
 * Null for anything else (empty, zero-form, unknown version or malformed bytes): such a settlement
 * attributes nothing to a service.
 */
export function decodeSettledServices(metadata: string): SettledServiceAmount[] | null {
  if (!metadata || metadata === '0x') return null
  try {
    const coder = AbiCoder.defaultAbiCoder()
    const [version] = coder.decode(['uint256'], metadata) as unknown as [bigint]
    if (version === 3n) {
      const words = coder.decode(['uint256', 'uint256', 'uint256', 'uint256', 'uint256', SERVICE_TUPLE_V3], metadata)
      return (words[5] as Array<Record<string, unknown>>).map((service) => ({
        serviceId: String(service.serviceId).toLowerCase(),
        cumulativeAmount: BigInt(service.cumulativeAmount as bigint),
      }))
    }
    return decodeSpendingAuthMetadata(metadata).services.map((service) => ({
      serviceId: service.serviceId.toLowerCase(),
      cumulativeAmount: service.cumulativeAmount,
    }))
  } catch {
    return null
  }
}

export interface ChannelSettledLog {
  channelId: string
  seller: string
  metadata: string
  blockNumber: number
  logIndex: number
}

/**
 * Revenue per seller and service in `[fromBlock, toBlock]`.
 *
 * Every settlement repeats the channel's cumulative amounts, so a settlement earns its service only
 * what grew since the channel's previous settlement. Pass logs from before `fromBlock` too (a
 * lookback): they set each channel's starting point and earn nothing. A channel whose earlier
 * settlement falls before the lookback counts in full on its first settlement in the window.
 */
export function serviceRevenueBySeller(
  logs: readonly ChannelSettledLog[],
  window: { fromBlock: number; toBlock: number },
): Map<string, Map<string, bigint>> {
  const ordered = [...logs].sort((left, right) => left.blockNumber - right.blockNumber || left.logIndex - right.logIndex)
  const lastByChannel = new Map<string, Map<string, bigint>>()
  const revenue = new Map<string, Map<string, bigint>>()
  for (const log of ordered) {
    if (log.blockNumber > window.toBlock) break
    const services = decodeSettledServices(log.metadata)
    if (!services) continue
    const channel = log.channelId.toLowerCase()
    const previous = lastByChannel.get(channel) ?? new Map<string, bigint>()
    const current = new Map(previous)
    const inWindow = log.blockNumber >= window.fromBlock
    const seller = getAddress(log.seller)
    for (const service of services) {
      const before = previous.get(service.serviceId) ?? 0n
      current.set(service.serviceId, service.cumulativeAmount > before ? service.cumulativeAmount : before)
      const delta = service.cumulativeAmount - before
      if (!inWindow || delta <= 0n) continue
      let bySeller = revenue.get(seller)
      if (!bySeller) revenue.set(seller, bySeller = new Map())
      bySeller.set(service.serviceId, (bySeller.get(service.serviceId) ?? 0n) + delta)
    }
    lastByChannel.set(channel, current)
  }
  return revenue
}

/** `AntseedChannels.ChannelSettled`, as the contract declares it. */
export const CHANNEL_SETTLED_ABI = [
  'event ChannelSettled(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint128 cumulativeAmount, uint128 delta, uint128 totalSettled, uint256 platformFee, bytes metadata)',
] as const

/** Base mines a block every 2 seconds; 7 days of blocks. */
export const DEFAULT_SETTLEMENT_LOOKBACK_BLOCKS = 302_400

/**
 * The first block whose timestamp is at or after `timestamp` (binary search, ~log2(head) reads).
 * The head block when every block is older.
 */
export async function blockAtOrAfter(
  provider: Pick<Provider, 'getBlock' | 'getBlockNumber'>,
  timestamp: number,
  floor = 0,
): Promise<number> {
  let low = floor
  let high = await provider.getBlockNumber()
  const timeOf = async (block: number): Promise<number> => {
    const header = await provider.getBlock(block)
    if (!header) throw new Error(`block ${block} not found`)
    return header.timestamp
  }
  if (await timeOf(high) < timestamp) return high
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (await timeOf(middle) < timestamp) low = middle + 1
    else high = middle
  }
  return low
}

/** Blocks of an epoch from its start and end times; `toBlock` is the head while the epoch runs. */
export async function epochBlockRange(
  provider: Pick<Provider, 'getBlock' | 'getBlockNumber'>,
  window: { startedAt: number; endsAt: number },
): Promise<{ fromBlock: number; toBlock: number }> {
  const fromBlock = await blockAtOrAfter(provider, window.startedAt)
  const head = await provider.getBlockNumber()
  const next = await blockAtOrAfter(provider, window.endsAt, fromBlock)
  const toBlock = next >= head && (await provider.getBlock(head))!.timestamp < window.endsAt ? head : Math.max(fromBlock, next - 1)
  return { fromBlock, toBlock }
}

/**
 * `epoch`'s blocks: the recorded period (`AntseedEpochBoundaries.epochPeriod`) when both of its
 * boundaries are recorded, else the blocks found from the epoch's start and end times.
 */
export async function epochBlocks(
  store: { epochPeriod(epoch: bigint): Promise<{ startBlock: number; endBlock: number }> },
  provider: Pick<Provider, 'getBlock' | 'getBlockNumber'>,
  epoch: bigint,
  window: { startedAt: number; endsAt: number },
): Promise<{ fromBlock: number; toBlock: number }> {
  const recorded = await store.epochPeriod(epoch).catch(() => null)
  if (recorded && recorded.startBlock !== 0 && recorded.endBlock !== 0) {
    return { fromBlock: recorded.startBlock, toBlock: recorded.endBlock }
  }
  return epochBlockRange(provider, window)
}

/** `ChannelSettled` logs in `[fromBlock, toBlock]`, in `chunkBlocks` windows. */
export async function scanChannelSettlements(
  provider: Provider,
  channelsAddress: string,
  fromBlock: number,
  toBlock: number,
  chunkBlocks?: number,
): Promise<ChannelSettledLog[]> {
  const channels = new Contract(channelsAddress, CHANNEL_SETTLED_ABI, provider)
  const logs = await queryInBlockChunks(
    fromBlock,
    toBlock,
    (start, end) => channels.queryFilter(channels.filters.ChannelSettled!(), start, end),
    chunkBlocks === undefined ? {} : { chunkBlocks },
  )
  return logs.flatMap((log) => {
    if (!(log instanceof EventLog)) return []
    return [{
      channelId: String(log.args[0]),
      seller: String(log.args[2]),
      metadata: String(log.args[7]),
      blockNumber: log.blockNumber,
      logIndex: log.index,
    }]
  })
}
