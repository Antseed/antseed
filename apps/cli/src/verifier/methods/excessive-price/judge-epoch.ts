import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { getAddress, type Provider } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { readJsonIfExists, writeJsonAtomic } from '../../atomic-files.js'
import {
  PREDECESSOR_LOOKBACK_SECONDS, blockAtOrAfter, epochBlocks, modelUsageShare, readSettledVolume, sellerModelUsageShare,
  type ModelUsageShare, type SellerSettledVolume, type SettledVolume,
} from '../../usage-share.js'
import {
  DEFAULT_EXCESSIVE_PRICE_RATIO, EXCESSIVE_PRICE_FILE, judgeExcessivePrice,
  type CapturedOfferV1, type ExcessivePriceFileV1, type ExcessivePriceRecordV1,
} from './excessive-price.js'

/**
 * Every captured offer judged once per (agent, service, model): the latest offer of each counts. Offers of sellers
 * without an on-chain agent are left out (no audit can name them).
 */
export function judgeCapturedOffers(input: {
  epoch: bigint
  offers: readonly CapturedOfferV1[]
  usage:
    | ReadonlyMap<string, ModelUsageShare & { epoch: bigint }>
    | ((offer: CapturedOfferV1) => (ModelUsageShare & { epoch: bigint }) | null)
  ratio?: number
  minModelVolumeUsdc?: bigint
}): ExcessivePriceRecordV1[] {
  const latest = new Map<string, CapturedOfferV1>()
  for (const offer of input.offers) {
    if (!offer.agentId) continue
    const key = `${offer.model.toLowerCase()}\u0000${offer.agentId}\u0000${offer.offer.service.trim().toLowerCase()}`
    const seen = latest.get(key)
    if (!seen || seen.offer.receivedAt < offer.offer.receivedAt) latest.set(key, offer)
  }
  const records: ExcessivePriceRecordV1[] = []
  for (const offer of latest.values()) {
    const usage = typeof input.usage === 'function' ? input.usage(offer) : input.usage.get(offer.model)
    if (!usage) continue
    records.push(judgeExcessivePrice({
      epoch: input.epoch, model: offer.model, agentId: BigInt(offer.agentId!), offer: offer.offer, cap: offer.cap,
      ratio: input.ratio ?? DEFAULT_EXCESSIVE_PRICE_RATIO,
      ...(input.minModelVolumeUsdc !== undefined ? { minModelVolumeUsdc: input.minModelVolumeUsdc } : {}),
      usage,
    }))
  }
  return records.sort((a, b) => a.model.localeCompare(b.model) || (BigInt(a.agentId) < BigInt(b.agentId) ? -1 : BigInt(a.agentId) > BigInt(b.agentId) ? 1 : a.serviceHash.localeCompare(b.serviceHash)))
}

/** A finished epoch's settled volume as kept on disk: a finished epoch's settlements never change. */
/** Version 3: stores per-seller per-service revenue and totals (`bySeller`) alongside the network totals. */
export interface SettledVolumeCacheV1 {
  version: 3
  kind: 'antseed-verifier-settled-volume'
  chainId: string
  channelsAddress: string
  epoch: string
  blocks: { fromBlock: number; toBlock: number }
  lookbackFromBlock: number
  byService: Record<string, string>
  total: string
  bySeller: Record<string, { byService: Record<string, string>; total: string }>
}

/** Where `epoch`'s settled volume on one channels contract is kept. */
export function settledVolumeCachePath(cacheDir: string, chainId: bigint, channelsAddress: string, epoch: bigint): string {
  return join(cacheDir, 'settled-volume', `${chainId}-${channelsAddress.toLowerCase()}-${epoch}.json`)
}

async function readCachedVolume(path: string, key: { chainId: bigint; channelsAddress: string; epoch: bigint }): Promise<SettledVolume | null> {
  const cached = await readJsonIfExists<SettledVolumeCacheV1>(path).catch(() => null)
  if (!cached || cached.version !== 3 || cached.kind !== 'antseed-verifier-settled-volume' || !cached.bySeller) return null
  if (cached.chainId !== key.chainId.toString() || cached.epoch !== key.epoch.toString()
    || cached.channelsAddress.toLowerCase() !== key.channelsAddress.toLowerCase()) return null
  const bySeller = new Map<string, SellerSettledVolume>()
  for (const [seller, entry] of Object.entries(cached.bySeller)) {
    bySeller.set(getAddress(seller), {
      byService: new Map(Object.entries(entry.byService).map(([id, amount]) => [id, BigInt(amount)])),
      total: BigInt(entry.total),
    })
  }
  return {
    byService: new Map(Object.entries(cached.byService).map(([id, amount]) => [id, BigInt(amount)])),
    total: BigInt(cached.total),
    bySeller,
  }
}

/**
 * The settled volume of the last finished epoch (`epoch - 1`): from the cache when an earlier submit read it, else from
 * the chain (its recorded block period when both boundaries are recorded, else the blocks found from its start and end
 * times; predecessors from a sweep of `lookbackBlocks` blocks, two weeks of blocks by default), then cached.
 */
export async function previousEpochVolume(input: {
  suite: VerificationV2Suite
  provider: Provider
  epoch: bigint
  chainId: bigint
  channelsAddress: string
  channelsDeployBlock: number
  /** The directory the volume is cached in; no cache without it. */
  cacheDir?: string
  /** Blocks before the epoch the predecessor sweep reads (`verifier.predecessorLookbackBlocks`). */
  lookbackBlocks?: number
  chunkBlocks?: number
  /** The `ChannelSettled` scan of a block range (tests); the channels contract's logs by default. */
  scan?: Parameters<typeof readSettledVolume>[0]['scan']
}): Promise<{ epoch: bigint; volume: SettledVolume; cached: boolean } | null> {
  const previous = input.epoch - 1n
  if (previous < 0n) return null
  const key = { chainId: input.chainId, channelsAddress: input.channelsAddress, epoch: previous }
  const path = input.cacheDir ? settledVolumeCachePath(input.cacheDir, input.chainId, input.channelsAddress, previous) : null
  const cached = path ? await readCachedVolume(path, key) : null
  if (cached) return { epoch: previous, volume: cached, cached: true }
  const [startedAt, endsAt] = await Promise.all([input.suite.registry.epochStartTime(previous), input.suite.registry.epochStartTime(input.epoch)])
  const store = {
    epochPeriod: async (epoch: bigint) => {
      const period = await input.suite.boundaries.epochPeriod(epoch)
      return { startBlock: Number(period.startBlock), endBlock: Number(period.endBlock) }
    },
  }
  const blocks = await epochBlocks(store, input.provider, previous, { startedAt: Number(startedAt), endsAt: Number(endsAt) })
  const lookbackFromBlock = input.lookbackBlocks !== undefined
    ? Math.max(0, blocks.fromBlock - input.lookbackBlocks)
    : await blockAtOrAfter(input.provider, Number(startedAt) - PREDECESSOR_LOOKBACK_SECONDS, input.channelsDeployBlock)
  const volume = await readSettledVolume({
    provider: input.provider,
    channelsAddress: input.channelsAddress,
    channelsDeployBlock: input.channelsDeployBlock,
    blocks,
    lookbackFromBlock,
    ...(input.chunkBlocks !== undefined ? { chunkBlocks: input.chunkBlocks } : {}),
    ...(input.scan ? { scan: input.scan } : {}),
  })
  if (path) {
    const file: SettledVolumeCacheV1 = {
      version: 3, kind: 'antseed-verifier-settled-volume', chainId: input.chainId.toString(),
      channelsAddress: input.channelsAddress.toLowerCase(), epoch: previous.toString(), blocks, lookbackFromBlock,
      byService: Object.fromEntries([...volume.byService].map(([id, amount]) => [id, amount.toString()])),
      total: volume.total.toString(),
      bySeller: Object.fromEntries([...volume.bySeller].map(([seller, entry]) => [
        seller,
        {
          byService: Object.fromEntries([...entry.byService].map(([id, amount]) => [id, amount.toString()])),
          total: entry.total.toString(),
        },
      ])),
    }
    await mkdir(dirname(path), { recursive: true })
    await writeJsonAtomic(path, file)
  }
  return { epoch: previous, volume, cached: false }
}

/** Each model's network-wide share of a finished epoch's settled volume, under its service names. */
export function usageShares(
  read: { epoch: bigint; volume: SettledVolume },
  models: ReadonlyMap<string, readonly string[]>,
): Map<string, ModelUsageShare & { epoch: bigint }> {
  return new Map([...models].map(([model, names]) => [model, { ...modelUsageShare(read.volume, model, names), epoch: read.epoch }]))
}

function peerAddressOf(peerId: string): string | null {
  const bare = peerId.trim().replace(/^0x/i, '')
  if (!/^[0-9a-fA-F]{40}$/.test(bare)) return null
  return getAddress(`0x${bare}`)
}

/**
 * Per-seller usage-share resolver for `judgeCapturedOffers`: measures each offer's model against THAT seller's own
 * settled volume in the last finished epoch (`> 20%`). When `sellerByAgent` is passed (from `ownerOf(agentId)` on
 * chain), it maps each `agentId` to its authoritative on-chain seller address (covering both EOA and proxy-contract
 * sellers); an unknown agent returns null and is skipped.
 */
export function sellerUsageShare(
  read: { epoch: bigint; volume: SettledVolume },
  models: ReadonlyMap<string, readonly string[]>,
  sellerByAgent?: ReadonlyMap<string, string>,
): (offer: CapturedOfferV1) => (ModelUsageShare & { epoch: bigint }) | null {
  return (offer) => {
    if (!offer.agentId) return null
    const seller = sellerByAgent ? sellerByAgent.get(offer.agentId) ?? null : peerAddressOf(offer.offer.peerId)
    if (!seller) return null
    const names = models.get(offer.model) ?? [offer.offer.service]
    return { ...sellerModelUsageShare(read.volume, seller, offer.model, names), epoch: read.epoch }
  }
}

/** Where an epoch's excessive-price records are kept: in its evidence directory, beside its runs. */
export function excessivePriceFilePath(evidenceDir: string, epoch: string): string {
  return join(evidenceDir, 'epochs', epoch, EXCESSIVE_PRICE_FILE)
}

export async function writeExcessivePriceFile(evidenceDir: string, epoch: string, records: readonly ExcessivePriceRecordV1[]): Promise<string> {
  const path = excessivePriceFilePath(evidenceDir, epoch)
  await mkdir(dirname(path), { recursive: true })
  const file: ExcessivePriceFileV1 = { version: 1, kind: 'antseed-verifier-excessive-price-records', epoch, records: [...records] }
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`)
  return path
}
