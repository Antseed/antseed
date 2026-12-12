import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Provider } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { epochBlocks, readModelUsageShares, type ModelUsageShare } from '../../usage-share.js'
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
  usage: ReadonlyMap<string, ModelUsageShare & { epoch: bigint }>
  ratio?: number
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
    const usage = input.usage.get(offer.model)
    if (!usage) continue
    records.push(judgeExcessivePrice({
      epoch: input.epoch, model: offer.model, agentId: BigInt(offer.agentId!), offer: offer.offer, cap: offer.cap,
      ratio: input.ratio ?? DEFAULT_EXCESSIVE_PRICE_RATIO, usage,
    }))
  }
  return records.sort((a, b) => a.model.localeCompare(b.model) || (BigInt(a.agentId) < BigInt(b.agentId) ? -1 : BigInt(a.agentId) > BigInt(b.agentId) ? 1 : a.serviceHash.localeCompare(b.serviceHash)))
}

/**
 * The usage share of each model in the last finished epoch (`epoch - 1`), from the chain: its recorded block period
 * when both boundaries are recorded, else the blocks found from its start and end times.
 */
export async function previousEpochUsage(input: {
  suite: VerificationV2Suite
  provider: Provider
  epoch: bigint
  channelsAddress: string
  channelsDeployBlock: number
  models: ReadonlyMap<string, readonly string[]>
  chunkBlocks?: number
}): Promise<Map<string, ModelUsageShare & { epoch: bigint }>> {
  const previous = input.epoch - 1n
  if (previous < 0n) return new Map()
  const [startedAt, endsAt] = await Promise.all([input.suite.registry.epochStartTime(previous), input.suite.registry.epochStartTime(input.epoch)])
  const store = {
    epochPeriod: async (epoch: bigint) => {
      const period = await input.suite.boundaries.epochPeriod(epoch)
      return { startBlock: Number(period.startBlock), endBlock: Number(period.endBlock) }
    },
  }
  const blocks = await epochBlocks(store, input.provider, previous, { startedAt: Number(startedAt), endsAt: Number(endsAt) })
  const shares = await readModelUsageShares({
    provider: input.provider,
    channelsAddress: input.channelsAddress,
    channelsDeployBlock: input.channelsDeployBlock,
    blocks,
    models: input.models,
    ...(input.chunkBlocks !== undefined ? { chunkBlocks: input.chunkBlocks } : {}),
  })
  return new Map([...shares].map(([model, share]) => [model, { ...share, epoch: previous }]))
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
