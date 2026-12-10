import { AbiCoder, getAddress } from 'ethers'
import { decodeSpendingAuthMetadata, getServiceMetadataId, serviceHash } from '@antseed/node/payments'

/**
 * Which services of a seller the activity canary probes: the ones buyers paid for most in the epoch,
 * read from the SpendingAuth metadata each `ChannelSettled` carries.
 *
 * Two hashes name a service and they are not the same:
 * - SpendingAuth metadata uses `keccak256(serviceId.trim())`, case-sensitive (`getServiceMetadataId`).
 * - KBF and the results layer use `keccak256(lowercase(serviceId.trim()))` (`serviceHash`).
 * Revenue is matched to a seller's advertised names through the first; the second is reported beside it.
 *
 * Unlike KBF, nothing here skips a service for its price or because no reference exists for it: a
 * seller priced above the KBF reference, or selling a model KBF cannot audit, still has its best sellers probed.
 */

/** Overflow entry of SpendingAuth metadata (`OTHER_SERVICES_METADATA_ID`): usage of services past the list limit. */
const OTHER_SERVICES_METADATA_ID = getServiceMetadataId('antseed:other-services')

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

export interface TopService {
  /** The advertised name, or null when the seller no longer advertises a service with this metadata id. */
  service: string | null
  /** Metadata service id (case-sensitive hash); what a quorum observation reports. */
  serviceId: string
  /** KBF / results-layer hash (lowercased), when the name is known. */
  serviceHash: string | null
  revenue: bigint
}

/**
 * The `count` services with the most revenue, highest first (ties: the lower service id first, so every
 * auditor picks the same ones). Names come from `advertised` by their exact metadata id; the overflow
 * entry is never picked, since it names no service.
 */
export function selectTopServices(
  revenueByService: ReadonlyMap<string, bigint>,
  advertised: readonly string[],
  count = 3,
): TopService[] {
  const names = new Map<string, string>()
  for (const name of advertised) {
    const id = getServiceMetadataId(name).toLowerCase()
    if (!names.has(id)) names.set(id, name.trim())
  }
  return [...revenueByService.entries()]
    .filter(([serviceId, revenue]) => revenue > 0n && serviceId !== OTHER_SERVICES_METADATA_ID.toLowerCase())
    .sort(([leftId, left], [rightId, right]) => (left === right ? (leftId < rightId ? -1 : 1) : left > right ? -1 : 1))
    .slice(0, count)
    .map(([serviceId, revenue]) => {
      const name = names.get(serviceId) ?? null
      return { service: name, serviceId, serviceHash: name === null ? null : serviceHash(name), revenue }
    })
}
