import { AbiCoder, Contract, EventLog, Interface, getAddress, type Provider } from 'ethers'
import { decodeSpendingAuthMetadata, forEachBlockChunk, getServiceMetadataId, queryInBlockChunks } from '@antseed/node/payments'

/**
 * Settled volume per seller and service, read from the SpendingAuth metadata each `ChannelSettled`
 * carries, and from it the share of a seller's own volume each service makes up.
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
  /** `ChannelSettled.delta`: the USDC base units this settlement moved, whatever its metadata says. */
  delta: bigint
  blockNumber: number
  logIndex: number
}

/**
 * What each service grew by over the channel's `previous` amounts in one settlement, and the amounts after it. A
 * settlement that lists a service more than once says one cumulative amount of it, the highest, never their sum.
 */
function serviceGrowth(
  services: readonly SettledServiceAmount[], previous: ReadonlyMap<string, bigint>,
): { growth: Map<string, bigint>; current: Map<string, bigint> } {
  const current = new Map(previous)
  const growth = new Map<string, bigint>()
  for (const { serviceId, cumulativeAmount } of services) {
    if (cumulativeAmount <= (current.get(serviceId) ?? 0n)) continue
    current.set(serviceId, cumulativeAmount)
    growth.set(serviceId, cumulativeAmount - (previous.get(serviceId) ?? 0n))
  }
  return { growth, current }
}

/**
 * Revenue per seller and service in `[fromBlock, toBlock]`.
 *
 * Every settlement repeats the channel's cumulative amounts, so a settlement earns its service only
 * what grew since the channel's previous settlement. Pass logs from before `fromBlock` too (a
 * lookback): they set each channel's starting point and earn nothing.
 *
 * The growth is reconciled with the settlement's `delta`, the amount it really moved. When the services grew by no
 * more than `delta` (the usual case), each earns its growth. When they grew by more, the channel's starting point is
 * unknown (its last earlier settlement falls before the lookback, so the cumulative amounts carry spend from before the
 * window), and each service earns only what it must have earned: `delta` less the other services' growth, never less
 * than zero. So no service is ever credited with spend from before the window.
 */
export function serviceRevenueBySeller(
  logs: readonly ChannelSettledLog[],
  window: { fromBlock: number; toBlock: number },
  /** Each channel's cumulative amounts at its last settlement before the window (`channelPredecessors`). */
  predecessors?: ReadonlyMap<string, ReadonlyMap<string, bigint>>,
): Map<string, Map<string, bigint>> {
  const ordered = [...logs].sort((left, right) => left.blockNumber - right.blockNumber || left.logIndex - right.logIndex)
  const lastByChannel = new Map<string, Map<string, bigint>>(
    [...(predecessors ?? new Map())].map(([channel, amounts]) => [channel.toLowerCase(), new Map(amounts)]),
  )
  const revenue = new Map<string, Map<string, bigint>>()
  for (const log of ordered) {
    if (log.blockNumber > window.toBlock) break
    const services = decodeSettledServices(log.metadata)
    if (!services) continue
    const channel = log.channelId.toLowerCase()
    const previous = lastByChannel.get(channel) ?? new Map<string, bigint>()
    const inWindow = log.blockNumber >= window.fromBlock
    const seller = getAddress(log.seller)
    const { growth, current } = serviceGrowth(services, previous)
    lastByChannel.set(channel, current)
    if (!inWindow) continue
    const grewInAll = [...growth.values()].reduce((sum, grew) => sum + grew, 0n)
    for (const [serviceId, grew] of growth) {
      const earned = grewInAll <= log.delta ? grew : log.delta - (grewInAll - grew)
      if (earned <= 0n) continue
      let bySeller = revenue.get(seller)
      if (!bySeller) revenue.set(seller, bySeller = new Map())
      bySeller.set(serviceId, (bySeller.get(serviceId) ?? 0n) + earned)
    }
  }
  return revenue
}

/** `AntseedChannels.ChannelSettled`, as the contract declares it. */
export const CHANNEL_SETTLED_ABI = [
  'event ChannelSettled(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint128 cumulativeAmount, uint128 delta, uint128 totalSettled, uint256 platformFee, bytes metadata)',
] as const

const CHANNEL_SETTLED_INTERFACE = new Interface(CHANNEL_SETTLED_ABI)
const CHANNEL_SETTLED_TOPIC = CHANNEL_SETTLED_INTERFACE.getEvent('ChannelSettled')!.topicHash
const SETTLED_SCAN_CONCURRENCY = 3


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

/**
 * Blocks of an epoch from its start and end times; `toBlock` is the head while the epoch runs. Null when the epoch has no
 * block: it has not started, or none was made in it.
 */
export async function epochBlockRange(
  provider: Pick<Provider, 'getBlock' | 'getBlockNumber'>,
  window: { startedAt: number; endsAt: number },
): Promise<{ fromBlock: number; toBlock: number } | null> {
  const head = await provider.getBlockNumber()
  const headBlock = await provider.getBlock(head)
  if (!headBlock) throw new Error(`block ${head} not found`)
  if (headBlock.timestamp < window.startedAt) return null
  const fromBlock = await blockAtOrAfter(provider, window.startedAt)
  if (headBlock.timestamp < window.endsAt) return { fromBlock, toBlock: head }
  // The first block past the epoch; the epoch's own first block when the epoch has none.
  const next = await blockAtOrAfter(provider, window.endsAt, fromBlock)
  return next === fromBlock ? null : { fromBlock, toBlock: next - 1 }
}

/**
 * `epoch`'s blocks: the recorded period (`AntseedEpochBoundaries.epochPeriod`) when both of its
 * boundaries are recorded, else the blocks found from the epoch's start and end times. Null when it has none.
 */
export async function epochBlocks(
  store: { epochPeriod(epoch: bigint): Promise<{ startBlock: number; endBlock: number }> },
  provider: Pick<Provider, 'getBlock' | 'getBlockNumber'>,
  epoch: bigint,
  window: { startedAt: number; endsAt: number },
): Promise<{ fromBlock: number; toBlock: number } | null> {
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
      delta: BigInt(log.args[4]),
      blockNumber: log.blockNumber,
      logIndex: log.index,
    }]
  })
}

/**
 * Each channel's cumulative per-service amounts at its last settlement strictly before `fromBlock`, from one sweep of
 * the settlements before the window (`lookbackLogs`): the predecessor of each window channel's first settlement. A
 * channel whose last earlier settlement is older than the sweep has none, and its first settlement in the window earns
 * only what its `delta` proves (`serviceRevenueBySeller`).
 */
export function channelPredecessors(
  lookbackLogs: readonly ChannelSettledLog[],
  windowLogs: readonly ChannelSettledLog[],
  fromBlock: number,
): Map<string, Map<string, bigint>> {
  const channels = new Set(windowLogs.filter((log) => log.blockNumber >= fromBlock).map((log) => log.channelId.toLowerCase()))
  const out = new Map<string, Map<string, bigint>>()
  const ordered = lookbackLogs
    .filter((log) => log.blockNumber < fromBlock && channels.has(log.channelId.toLowerCase()))
    .sort((left, right) => left.blockNumber - right.blockNumber || left.logIndex - right.logIndex)
  for (const log of ordered) {
    const channel = log.channelId.toLowerCase()
    const amounts = out.get(channel) ?? new Map<string, bigint>()
    // Cumulative amounts only grow, but a settlement may omit a service: carry the highest seen per service.
    for (const service of decodeSettledServices(log.metadata) ?? []) {
      const before = amounts.get(service.serviceId) ?? 0n
      if (service.cumulativeAmount > before) amounts.set(service.serviceId, service.cumulativeAmount)
    }
    if (amounts.size > 0) out.set(channel, amounts)
  }
  return out
}

/**
 * Everything settled in `[fromBlock, toBlock]` per seller: the sum of each seller's settlements'
 * `delta`, including spend no service can be credited with.
 */
export function settledTotalBySeller(logs: readonly ChannelSettledLog[], window: { fromBlock: number; toBlock: number }): Map<string, bigint> {
  const totals = new Map<string, bigint>()
  for (const log of logs) {
    if (log.blockNumber < window.fromBlock || log.blockNumber > window.toBlock) continue
    const seller = getAddress(log.seller)
    totals.set(seller, (totals.get(seller) ?? 0n) + log.delta)
  }
  return totals
}

/**
 * Everything settled in `[fromBlock, toBlock]`: the sum of the settlements' `delta`, including what no service can be
 * credited with (metadata that does not decode, spend the metadata does not attribute).
 */
export function settledTotal(logs: readonly ChannelSettledLog[], window: { fromBlock: number; toBlock: number }): bigint {
  return logs
    .filter((log) => log.blockNumber >= window.fromBlock && log.blockNumber <= window.toBlock)
    .reduce((sum, log) => sum + log.delta, 0n)
}

/** One seller's settled volume in an epoch: per metadata service id, and across all of that seller's settlements. */
export interface SellerSettledVolume {
  byService: Map<string, bigint>
  /** Every settlement `delta` for this seller in the epoch, attributed to a service or not. */
  total: bigint
}

/**
 * Settled volume per metadata service id (network-wide and per seller), from per-seller revenue and totals.
 * `total` (the settled deltas, `settledTotal`) and `sellerTotals` (`settledTotalBySeller`) preserve spend that
 * no service could be credited with; when omitted, totals default to the sum of attributed revenue. A seller address is
 * one seller however it is cased.
 */
export function settledVolume(
  revenue: ReadonlyMap<string, ReadonlyMap<string, bigint>>,
  total?: bigint,
  sellerTotals?: ReadonlyMap<string, bigint>,
): SettledVolume {
  const byService = new Map<string, bigint>()
  const bySeller = new Map<string, SellerSettledVolume>()
  let attributed = 0n
  const sellerOf = (address: string): SellerSettledVolume => {
    const seller = getAddress(address)
    let volume = bySeller.get(seller)
    if (!volume) bySeller.set(seller, volume = { byService: new Map(), total: 0n })
    return volume
  }
  for (const [address, services] of revenue) {
    const seller = sellerOf(address)
    for (const [serviceId, amount] of services) {
      seller.byService.set(serviceId, (seller.byService.get(serviceId) ?? 0n) + amount)
      seller.total += amount
      byService.set(serviceId, (byService.get(serviceId) ?? 0n) + amount)
      attributed += amount
    }
  }
  const totals = new Map<string, bigint>()
  for (const [address, amount] of sellerTotals ?? []) totals.set(getAddress(address), (totals.get(getAddress(address)) ?? 0n) + amount)
  for (const [seller, amount] of totals) sellerOf(seller).total = amount
  return { byService, total: total ?? attributed, bySeller }
}

/** The usage share of one model: its services' settled volume over the measured settled volume. */
export interface ModelUsageShare {
  model: string
  /** Checksummed seller address when measured against one seller's settled volume. */
  seller?: string
  /** USDC base units settled for the model's services in the epoch. */
  modelVolume: bigint
  /** USDC base units settled in the epoch: every settlement's `delta`, attributed to a service or not. */
  totalVolume: bigint
  /** Floor of the share in bps (display only; `topUsed` decides). */
  shareBps: bigint
  /** Strictly above the threshold (`> 20%` per seller for `sellerModelUsageShare`, `> 10%` network-wide for `modelUsageShare`). */
  topUsed: boolean
  /** The metadata service ids counted for the model. */
  serviceIds: string[]
}

/** The network-wide share above which a model is top-used: strictly more than 1/TOP_USED_DENOMINATOR (10%). */
export const TOP_USED_DENOMINATOR = 10n

/** The per-seller share above which a seller's model is heavily used: strictly more than 1/SELLER_TOP_USED_DENOMINATOR (20%). */
export const SELLER_TOP_USED_DENOMINATOR = 5n

function usageShareOf(
  volume: { byService: ReadonlyMap<string, bigint>; total: bigint },
  model: string,
  serviceNames: readonly string[],
  denominator: bigint,
  seller?: string,
): ModelUsageShare {
  const serviceIds = [...new Set(serviceNames.map((name) => name.trim()).filter(Boolean).map((name) => getServiceMetadataId(name).toLowerCase()))].sort()
  const modelVolume = serviceIds.reduce((sum, id) => sum + (volume.byService.get(id) ?? 0n), 0n)
  const totalVolume = volume.total
  return {
    model,
    ...(seller ? { seller } : {}),
    modelVolume,
    totalVolume,
    shareBps: totalVolume === 0n ? 0n : (modelVolume * 10_000n) / totalVolume,
    topUsed: totalVolume > 0n && denominator * modelVolume > totalVolume,
    serviceIds,
  }
}

/**
 * `model`'s share of the network-wide volume. A service counts for the model under each of its advertised names:
 * metadata ids are case-sensitive (`keccak256(serviceId.trim())`), so every spelling a seller advertises is listed.
 */
export function modelUsageShare(
  volume: { byService: ReadonlyMap<string, bigint>; total: bigint },
  model: string,
  serviceNames: readonly string[],
): ModelUsageShare {
  return usageShareOf(volume, model, serviceNames, TOP_USED_DENOMINATOR)
}

/**
 * `model`'s share of one seller's own settled volume in the epoch: strictly more than 20%
 * (`SELLER_TOP_USED_DENOMINATOR * modelVolume > sellerTotalVolume`, exact). A seller with no settled volume
 * in the epoch has `topUsed: false`.
 */
export function sellerModelUsageShare(
  volume: Pick<SettledVolume, 'bySeller'>,
  seller: string,
  model: string,
  serviceNames: readonly string[],
): ModelUsageShare {
  const checksummed = getAddress(seller)
  const sellerVol = volume.bySeller.get(checksummed) ?? { byService: new Map<string, bigint>(), total: 0n }
  return usageShareOf(sellerVol, model, serviceNames, SELLER_TOP_USED_DENOMINATOR, checksummed)
}

/** How far before an epoch the predecessor sweep reads by default: two weeks of blocks. */
export const PREDECESSOR_LOOKBACK_SECONDS = 14 * 24 * 60 * 60

/** An epoch's settled volume per metadata service id (network-wide and per seller), and in all. */
export interface SettledVolume {
  byService: Map<string, bigint>
  total: bigint
  bySeller: Map<string, SellerSettledVolume>
}

/**
 * One finished epoch's settled volume, on chain data alone: the epoch's settlements, then one sweep of the settlements
 * in `[lookbackFromBlock, blocks.fromBlock)` for each channel's predecessor (never earlier than the channels
 * contract's deployment), then the per-service deltas. The total is every settlement's `delta`, so spend no service is
 * credited with still counts against each model's share. Two bounded log scans, whatever the number of channels; none for
 * an epoch without a block (`epochBlocks`), whose volume is empty.
 */
export async function readSettledVolume(input: {
  provider: Provider
  channelsAddress: string
  channelsDeployBlock: number
  blocks: { fromBlock: number; toBlock: number } | null
  lookbackFromBlock: number
  chunkBlocks?: number
  /** The `ChannelSettled` scan of a block range (tests); streaming `provider.getLogs` by default. */
  scan?: (fromBlock: number, toBlock: number) => Promise<ChannelSettledLog[]>
}): Promise<SettledVolume> {
  const { provider, channelsAddress, blocks } = input
  if (blocks === null) return settledVolume(new Map(), 0n)
  if (input.scan) {
    const logs = await input.scan(blocks.fromBlock, blocks.toBlock)
    const sweepFrom = Math.max(input.channelsDeployBlock, input.lookbackFromBlock)
    const lookback = logs.length === 0 || sweepFrom >= blocks.fromBlock ? [] : await input.scan(sweepFrom, blocks.fromBlock - 1)
    return settledVolume(
      serviceRevenueBySeller(logs, blocks, channelPredecessors(lookback, logs, blocks.fromBlock)),
      settledTotal(logs, blocks),
      settledTotalBySeller(logs, blocks),
    )
  }

  // Stream `ChannelSettled` chunks instead of holding tens of thousands of raw ethers EventLog objects in RAM.
  interface DecodedWindowSettlement {
    channel: string
    seller: string
    services: SettledServiceAmount[]
    delta: bigint
    blockNumber: number
    logIndex: number
  }
  const windowEvents: DecodedWindowSettlement[] = []
  const windowChannels = new Set<string>()
  const sellerTotals = new Map<string, bigint>()
  let total = 0n
  const chunkOpts = {
    ...(input.chunkBlocks !== undefined ? { chunkBlocks: input.chunkBlocks } : {}),
    concurrency: SETTLED_SCAN_CONCURRENCY,
  }

  await forEachBlockChunk(
    blocks.fromBlock,
    blocks.toBlock,
    (start, end) => provider.getLogs({ address: channelsAddress, topics: [CHANNEL_SETTLED_TOPIC], fromBlock: start, toBlock: end }),
    (rawLogs) => {
      for (const log of rawLogs) {
        if (log.blockNumber < blocks.fromBlock || log.blockNumber > blocks.toBlock) continue
        const parsed = CHANNEL_SETTLED_INTERFACE.parseLog({ topics: [...log.topics], data: log.data })
        if (!parsed) continue
        const seller = getAddress(String(parsed.args[2]))
        const delta = BigInt(parsed.args[4])
        total += delta
        sellerTotals.set(seller, (sellerTotals.get(seller) ?? 0n) + delta)
        const services = decodeSettledServices(String(parsed.args[7]))
        if (!services || services.length === 0) continue
        const channel = String(parsed.args[0]).toLowerCase()
        windowChannels.add(channel)
        windowEvents.push({
          channel,
          seller,
          services,
          delta,
          blockNumber: log.blockNumber,
          logIndex: log.index,
        })
      }
    },
    chunkOpts,
  )

  const predecessors = new Map<string, Map<string, bigint>>()
  const sweepFrom = Math.max(input.channelsDeployBlock, input.lookbackFromBlock)
  if (windowChannels.size > 0 && sweepFrom < blocks.fromBlock) {
    await forEachBlockChunk(
      sweepFrom,
      blocks.fromBlock - 1,
      (start, end) => provider.getLogs({ address: channelsAddress, topics: [CHANNEL_SETTLED_TOPIC], fromBlock: start, toBlock: end }),
      (rawLogs) => {
        for (const log of rawLogs) {
          if (log.blockNumber >= blocks.fromBlock) continue
          const topicChannel = log.topics[1]?.toLowerCase()
          if (!topicChannel || !windowChannels.has(topicChannel)) continue
          const parsed = CHANNEL_SETTLED_INTERFACE.parseLog({ topics: [...log.topics], data: log.data })
          if (!parsed) continue
          const services = decodeSettledServices(String(parsed.args[7]))
          if (!services || services.length === 0) continue
          let amounts = predecessors.get(topicChannel)
          if (!amounts) predecessors.set(topicChannel, amounts = new Map())
          for (const service of services) {
            const before = amounts.get(service.serviceId) ?? 0n
            if (service.cumulativeAmount > before) amounts.set(service.serviceId, service.cumulativeAmount)
          }
        }
      },
      chunkOpts,
    )
  }

  windowEvents.sort((left, right) => left.blockNumber - right.blockNumber || left.logIndex - right.logIndex)
  const lastByChannel = new Map<string, Map<string, bigint>>(
    [...predecessors].map(([channel, amounts]) => [channel, new Map(amounts)]),
  )
  const revenue = new Map<string, Map<string, bigint>>()
  for (const event of windowEvents) {
    const previous = lastByChannel.get(event.channel) ?? new Map<string, bigint>()
    const { growth, current } = serviceGrowth(event.services, previous)
    lastByChannel.set(event.channel, current)
    const grewInAll = [...growth.values()].reduce((sum, grew) => sum + grew, 0n)
    for (const [serviceId, grew] of growth) {
      const earned = grewInAll <= event.delta ? grew : event.delta - (grewInAll - grew)
      if (earned <= 0n) continue
      let bySeller = revenue.get(event.seller)
      if (!bySeller) revenue.set(event.seller, bySeller = new Map())
      bySeller.set(serviceId, (bySeller.get(serviceId) ?? 0n) + earned)
    }
  }
  return settledVolume(revenue, total, sellerTotals)
}

/** Each model's usage share in one finished epoch (`readSettledVolume`). */
export async function readModelUsageShares(input: Parameters<typeof readSettledVolume>[0] & {
  models: ReadonlyMap<string, readonly string[]>
}): Promise<Map<string, ModelUsageShare>> {
  const volume = await readSettledVolume(input)
  return new Map([...input.models].map(([model, names]) => [model, modelUsageShare(volume, model, names)]))
}
