import { Contract, EventLog, type Provider } from 'ethers'
import { queryInBlockChunks } from '@antseed/node/payments'
import type { ChannelSettledLog } from './top-services.js'

/** `AntseedChannels.ChannelSettled` and the channel record, as the contract declares them. */
export const CHANNELS_ACTIVITY_ABI = [
  'event ChannelSettled(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint128 cumulativeAmount, uint128 delta, uint128 totalSettled, uint256 platformFee, bytes metadata)',
  'function channels(bytes32 channelId) external view returns (address buyer, address seller, uint128 deposit, uint128 settled, bytes32 metadataHash, uint256 deadline, uint256 settledAt, uint256 closeRequestedAt, uint8 status)',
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
 * `epoch`'s blocks: the store's recorded period when both of its boundaries are recorded (the blocks
 * the contracts themselves use), else the blocks found from the epoch's start and end times.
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
  const channels = new Contract(channelsAddress, CHANNELS_ACTIVITY_ABI, provider)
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

/** Reads one channel's on-chain record (what the quorum contract checks a GOOD probe against). */
export async function readChannelRecord(
  provider: Provider,
  channelsAddress: string,
  channelId: string,
): Promise<{ buyer: string; seller: string; settled: bigint; settledAt: bigint; status: number }> {
  const channels = new Contract(channelsAddress, CHANNELS_ACTIVITY_ABI, provider)
  const record = await channels.getFunction('channels')(channelId)
  return {
    buyer: String(record[0]),
    seller: String(record[1]),
    settled: BigInt(record[3]),
    settledAt: BigInt(record[6]),
    status: Number(record[8]),
  }
}
