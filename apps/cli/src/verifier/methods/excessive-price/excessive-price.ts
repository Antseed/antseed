import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { hexToBytes, verifySignature, type PeerInfo, type TokenPricingUsdPerMillion } from '@antseed/node'
import { decodeMetadata, encodeMetadataForSigning } from '@antseed/node/discovery'
import { serviceHash } from '@antseed/node/payments'
import { signedMetadataHex } from '../../../proxy/signed-metadata.js'
import type { AuditPriceCap } from '../../audit-price.js'
import type { ModelUsageShare } from '../../usage-share.js'
import { peerComparisonKey } from '../../utils.js'

/**
 * The excessive-price check (billing bit 4, `CHECK_EXCESSIVE_PRICE`): a seller that advertises an audited or catalog
 * model far above the model's reference price when that model made up more than 20% of that seller's own settled
 * volume in the last finished epoch AND settled at least $500 USDC on that model (`DEFAULT_EXCESSIVE_PRICE_MIN_MODEL_VOLUME_USDC`).
 * It sends the seller nothing ($0 probe cost); its whole evidence is public:
 *
 * - the offer: the seller's signed peer metadata as the auditor received it, so the price is the seller's word, not
 *   the auditor's;
 * - the usage share: that seller's settled volume on the model in the last finished epoch over that seller's whole
 *   settled volume in that epoch, from `ChannelSettled` metadata on chain (`usage-share.ts`); strictly above 20% and
 *   at least `minModelVolumeUsdc` (default $500 USDC) on the model;
 * - the reference: the model's reference price as the auditor resolved it (`resolveAuditPriceCap`), with its source.
 *
 * The seller flags when its input, output or cached-input price is above the reference times the ratio (default 1.2, 20% above;
 * cached input is held to the input reference). Prices are compared in integer micro-dollars and the ratio in bps,
 * so two auditors with the same inputs reach the same outcome. The offer is captured before the audit's own price
 * cap (`auditPriceRejection`) skips the seller: the sellers this check is about are exactly those.
 */

export const EXCESSIVE_PRICE_RULE_ID = 'excessive-price-v1' as const
export const DEFAULT_EXCESSIVE_PRICE_RATIO = 1.2
/** Minimum prior-epoch settled volume on the model before an excessive price flags: $500 USDC (6 decimals). */
export const DEFAULT_EXCESSIVE_PRICE_MIN_MODEL_VOLUME_USDC = 500_000_000n

export type ExcessivePriceOutcome = 'flag' | 'pass' | 'inconclusive' | 'not-applicable'

/** The seller's offer as signed in its peer metadata. */
export interface SignedOfferV1 {
  peerId: string
  /** The service as the seller advertises it. */
  service: string
  pricing: TokenPricingUsdPerMillion
  /** Hex of the signed metadata bytes (`encodeMetadata`: body and signature), verifiable against `peerId`. */
  signedMetadata: string
  metadataVersion: number
  /** Unix ms the auditor received the metadata. */
  receivedAt: number
}

export interface ExcessivePriceRecordV1 {
  version: 1
  kind: 'antseed-verifier-excessive-price'
  rule: typeof EXCESSIVE_PRICE_RULE_ID
  /** The epoch the record is made in; the usage share is of the epoch before it. */
  epoch: string
  model: string
  agentId: string
  service: string
  /** `keccak256(lowercase(service.trim()))`, as the billing audits key it. */
  serviceHash: string
  offer: SignedOfferV1
  reference: { model: string; source: AuditPriceCap['source']; pricing: TokenPricingUsdPerMillion }
  /** The ratio, in bps (15,000 = 1.5). */
  ratioBps: number
  /** Minimum prior-epoch settled volume on the model, in USDC base units (6 decimals). */
  minModelVolume?: string
  usage: { epoch: string; seller?: string; modelVolume: string; totalVolume: string; shareBps: string; topUsed: boolean; serviceIds: string[] }
  outcome: ExcessivePriceOutcome
  reason: string
}

/** USD per 1M tokens as integer micro-dollars (rounded to the nearest). */
export function microUsd(value: number): bigint {
  if (!Number.isFinite(value) || value < 0) throw new Error(`invalid price ${value}`)
  return BigInt(Math.round(value * 1_000_000))
}

/** A ratio such as 1.5 as bps (15,000); at least 1. */
export function ratioBps(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio < 1) throw new Error(`the excessive-price ratio must be at least 1, not ${ratio}`)
  return Math.round(ratio * 10_000)
}

/** Whether `price` is above `reference × ratioBps / 10,000`, exactly. */
export function aboveCap(price: number, reference: number, bps: number): boolean {
  return microUsd(price) * 10_000n > microUsd(reference) * BigInt(bps)
}

/** The seller's signed offer for `service`, from its peer metadata; null without metadata or a price for it. */
export function captureSignedOffer(peer: PeerInfo, service: string, pricing: TokenPricingUsdPerMillion, now = Date.now()): SignedOfferV1 | null {
  const metadata = peer.metadata
  const signed = signedMetadataHex(metadata)
  if (!metadata || signed === null) return null
  return { peerId: peer.peerId, service, pricing: { ...pricing }, signedMetadata: signed, metadataVersion: metadata.version, receivedAt: now }
}

const samePrice = (left: number | null | undefined, right: number | null | undefined) => (left ?? null) === (right ?? null)

/**
 * Why a captured offer is not the seller's word, or null when it is: its signed metadata decodes, is signed by the
 * offer's peer (either service order a seller may sign in), announces the offer's service, and prices it as the offer
 * says. A record on any other offer is `inconclusive`, never a flag: the evidence must not be the auditor's word.
 */
export function signedOfferProblem(offer: Pick<SignedOfferV1, 'peerId' | 'service' | 'pricing' | 'signedMetadata'>): string | null {
  let metadata: ReturnType<typeof decodeMetadata>
  try {
    metadata = decodeMetadata(hexToBytes(offer.signedMetadata.replace(/^0x/, '')))
  } catch (error) {
    return `its signed metadata does not decode (${error instanceof Error ? error.message : String(error)})`
  }
  if (peerComparisonKey(metadata.peerId) !== peerComparisonKey(offer.peerId)) return 'its signed metadata is another peer\'s'
  if (!metadata.signature) return 'its metadata is not signed'
  let signature: Uint8Array
  try {
    signature = hexToBytes(metadata.signature)
  } catch {
    return 'its metadata signature is not hex'
  }
  const signed = verifySignature(metadata.peerId, signature, encodeMetadataForSigning(metadata))
    || verifySignature(metadata.peerId, signature, encodeMetadataForSigning(metadata, { serviceOrder: 'code-unit' }))
  if (!signed) return 'its metadata signature is not the peer\'s'
  const service = offer.service.trim()
  const provider = metadata.providers.find((entry) => entry.services.some((name) => name.trim() === service))
  if (!provider) return `its signed metadata does not announce ${service}`
  const pricing = provider.servicePricing?.[service] ?? provider.defaultPricing
  if (!samePrice(pricing.inputUsdPerMillion, offer.pricing.inputUsdPerMillion)
    || !samePrice(pricing.outputUsdPerMillion, offer.pricing.outputUsdPerMillion)
    || !samePrice(pricing.cachedInputUsdPerMillion, offer.pricing.cachedInputUsdPerMillion)) {
    return `its signed metadata prices ${service} otherwise than the offer`
  }
  return null
}

/** Formats integer USDC base units (6 decimals) as a dollar string without float math. */
function formatUsdc(baseUnits: bigint): string {
  const whole = baseUnits / 1_000_000n
  const frac = baseUnits % 1_000_000n
  if (frac === 0n) return `$${whole}`
  if (frac % 10_000n === 0n) return `$${whole}.${(frac / 10_000n).toString().padStart(2, '0')}`
  return `$${whole}.${frac.toString().padStart(6, '0').replace(/0+$/, '')}`
}

/** Judges one offer. */
export function judgeExcessivePrice(input: {
  epoch: bigint
  model: string
  agentId: bigint
  offer: SignedOfferV1
  cap: Pick<AuditPriceCap, 'model' | 'reference' | 'source'> | null
  ratio: number
  /** Minimum prior-epoch settled volume on the model, in USDC base units (6 decimals). Defaults to $500. */
  minModelVolumeUsdc?: bigint
  usage: ModelUsageShare & { epoch: bigint }
}): ExcessivePriceRecordV1 {
  const bps = ratioBps(input.ratio)
  const minModelVolume = input.minModelVolumeUsdc ?? DEFAULT_EXCESSIVE_PRICE_MIN_MODEL_VOLUME_USDC
  if (minModelVolume < 0n) throw new Error(`the excessive-price minimum volume must be non-negative, not ${minModelVolume}`)
  const usage = {
    epoch: input.usage.epoch.toString(),
    ...(input.usage.seller ? { seller: input.usage.seller } : {}),
    modelVolume: input.usage.modelVolume.toString(),
    totalVolume: input.usage.totalVolume.toString(),
    shareBps: input.usage.shareBps.toString(),
    topUsed: input.usage.topUsed,
    serviceIds: [...input.usage.serviceIds],
  }
  const base = {
    version: 1 as const,
    kind: 'antseed-verifier-excessive-price' as const,
    rule: EXCESSIVE_PRICE_RULE_ID,
    epoch: input.epoch.toString(),
    model: input.model,
    agentId: input.agentId.toString(),
    service: input.offer.service,
    serviceHash: serviceHash(input.offer.service),
    offer: input.offer,
    reference: input.cap
      ? { model: input.cap.model, source: input.cap.source, pricing: { inputUsdPerMillion: input.cap.reference.inputUsdPerMillion, outputUsdPerMillion: input.cap.reference.outputUsdPerMillion } }
      : { model: input.model, source: 'configured' as const, pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    ratioBps: bps,
    minModelVolume: minModelVolume.toString(),
    usage,
  }
  if (!input.usage.topUsed) {
    return {
      ...base,
      outcome: 'not-applicable',
      reason: usage.seller
        ? `seller ${usage.seller} had ${usage.shareBps} bps of its epoch ${usage.epoch} settled volume on ${input.model}, not more than 20%`
        : `${input.model} had ${usage.shareBps} bps of epoch ${usage.epoch}'s settled volume, not more than 20%`,
    }
  }
  if (input.usage.modelVolume < minModelVolume) {
    return {
      ...base,
      outcome: 'not-applicable',
      reason: usage.seller
        ? `seller ${usage.seller} settled ${formatUsdc(input.usage.modelVolume)} on ${input.model} in epoch ${usage.epoch}, below the ${formatUsdc(minModelVolume)} minimum`
        : `${input.model} settled ${formatUsdc(input.usage.modelVolume)} in epoch ${usage.epoch}, below the ${formatUsdc(minModelVolume)} minimum`,
    }
  }
  if (!input.cap) return { ...base, outcome: 'inconclusive', reason: `no reference price for ${input.model}` }
  const unsigned = signedOfferProblem(input.offer)
  if (unsigned) return { ...base, outcome: 'inconclusive', reason: `the offer is not verifiable: ${unsigned}` }
  const reference = input.cap.reference
  const offer = input.offer.pricing
  const over: string[] = []
  if (aboveCap(offer.inputUsdPerMillion, reference.inputUsdPerMillion, bps)) over.push(`input $${offer.inputUsdPerMillion} > $${reference.inputUsdPerMillion} × ${bps / 10_000}`)
  if (aboveCap(offer.outputUsdPerMillion, reference.outputUsdPerMillion, bps)) over.push(`output $${offer.outputUsdPerMillion} > $${reference.outputUsdPerMillion} × ${bps / 10_000}`)
  if (offer.cachedInputUsdPerMillion != null && aboveCap(offer.cachedInputUsdPerMillion, reference.inputUsdPerMillion, bps)) {
    over.push(`cached input $${offer.cachedInputUsdPerMillion} > $${reference.inputUsdPerMillion} × ${bps / 10_000}`)
  }
  if (over.length > 0) return { ...base, outcome: 'flag', reason: `priced above the reference on a model with >20% of the seller's volume (${formatUsdc(input.usage.modelVolume)} settled): ${over.join('; ')}` }
  return { ...base, outcome: 'pass', reason: `priced within ${bps / 10_000}× the reference` }
}

/** The file one run's excessive-price records go in, beside its manifest. */
export const EXCESSIVE_PRICE_FILE = 'excessive-price.json'

export interface ExcessivePriceFileV1 {
  version: 1
  kind: 'antseed-verifier-excessive-price-records'
  epoch: string
  records: ExcessivePriceRecordV1[]
}

/** An offer a run saw, with the model and the reference price the run priced it against. */
export interface CapturedOfferV1 {
  model: string
  agentId: string | null
  offer: SignedOfferV1
  cap: Pick<AuditPriceCap, 'model' | 'reference' | 'source' | 'upstreamModel'>
}

export interface CapturedOffersFileV1 {
  version: 1
  kind: 'antseed-verifier-captured-offers'
  runId: string
  epoch: string
  offers: CapturedOfferV1[]
}

/** Where a run's captured offers go: beside its manifest. */
export function capturedOffersPath(evidenceDir: string, runId: string): string {
  return join(evidenceDir, 'runs', `${runId}.offers.json`)
}

/**
 * Collects one offer per (peer, service, model) during a run. Bounded by what the buyer sees: one signed metadata
 * blob per seller, service and audited model (a few KB each), so a run's file stays small whatever it audits.
 */
export class OfferCapture {
  private readonly offers = new Map<string, CapturedOfferV1>()

  observe(model: string, peer: PeerInfo, service: string, pricing: TokenPricingUsdPerMillion, cap: CapturedOfferV1['cap'], now?: number): void {
    const key = `${model.trim().toLowerCase()}\u0000${peer.peerId.toLowerCase()}\u0000${service.trim().toLowerCase()}`
    if (this.offers.has(key)) return
    const offer = captureSignedOffer(peer, service, pricing, now)
    if (!offer) return
    const agentId = typeof peer.onChainAgentId === 'number' && peer.onChainAgentId > 0 ? String(peer.onChainAgentId) : null
    this.offers.set(key, {
      model,
      agentId,
      offer,
      cap: {
        model: cap.model,
        reference: { ...cap.reference },
        source: cap.source,
        ...(cap.upstreamModel ? { upstreamModel: cap.upstreamModel } : {}),
      },
    })
  }

  get size(): number {
    return this.offers.size
  }

  async write(evidenceDir: string, runId: string, epoch: string): Promise<string | null> {
    if (this.offers.size === 0) return null
    const path = capturedOffersPath(evidenceDir, runId)
    await mkdir(dirname(path), { recursive: true })
    const file: CapturedOffersFileV1 = { version: 1, kind: 'antseed-verifier-captured-offers', runId, epoch, offers: [...this.offers.values()] }
    await writeFile(path, `${JSON.stringify(file, null, 2)}\n`)
    return path
  }
}

function isValidTokenOffer(pricing: TokenPricingUsdPerMillion | undefined): pricing is TokenPricingUsdPerMillion {
  if (!pricing) return false
  if (!Number.isFinite(pricing.inputUsdPerMillion) || pricing.inputUsdPerMillion < 0) return false
  if (!Number.isFinite(pricing.outputUsdPerMillion) || pricing.outputUsdPerMillion < 0) return false
  if (pricing.cachedInputUsdPerMillion != null
    && (!Number.isFinite(pricing.cachedInputUsdPerMillion) || pricing.cachedInputUsdPerMillion < 0)) return false
  return true
}

/**
 * Captures every valid signed service offer across `peers` that resolves to a reference price via `resolve`
 * (covering both `AUDITED_MODELS` and any OpenRouter-catalog model such as `gpt-5.4-pro`, `gpt-5.5-pro`,
 * `gpt-6.2-astra`, `gpt-6-astra`), at $0 probe cost. Reads pricing straight from `peer.metadata.providers` so
 * every captured offer matches `signedOfferProblem`.
 */
export function captureCatalogOffers(
  capture: OfferCapture,
  peers: readonly PeerInfo[],
  resolve: (service: string) => CapturedOfferV1['cap'] | null,
  now?: number,
): number {
  const before = capture.size
  for (const peer of peers) {
    const metadata = peer.metadata
    if (!metadata?.signature) continue
    for (const provider of metadata.providers) {
      for (const rawService of provider.services) {
        const service = rawService.trim()
        if (!service) continue
        const pricing = provider.servicePricing?.[service] ?? provider.defaultPricing
        if (!isValidTokenOffer(pricing)) continue
        const cap = resolve(service)
        if (!cap) continue
        capture.observe(cap.model, peer, service, pricing, cap, now)
      }
    }
  }
  return capture.size - before
}

/** The offers the given runs captured; a run without a file captured none, and an unreadable file is warned about and skipped. */
export async function readCapturedOffers(
  evidenceDir: string,
  runIds: readonly string[],
  onWarn: (message: string) => void = (message) => console.warn(message),
): Promise<CapturedOfferV1[]> {
  const out: CapturedOfferV1[] = []
  for (const runId of runIds) {
    const path = capturedOffersPath(evidenceDir, runId)
    try {
      const file = JSON.parse(await readFile(path, 'utf8')) as CapturedOffersFileV1
      if (file.kind !== 'antseed-verifier-captured-offers' || !Array.isArray(file.offers)) continue
      out.push(...file.offers)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      onWarn(`Skipped the captured offers of run ${runId}: could not read ${path} (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  return out
}
