// ── Buyer-side cost estimation using tokenx ──────────────────────────

import { estimateTokenCount } from 'tokenx';
import {
  isFreeUnitBillingModel,
  validateUnitBillingModelV1,
} from '@antseed/protocol/billing';
import type { PricingLevel, ServiceTokenPricing } from '@antseed/protocol/peer-metadata';
import { hasExtendedTokenPricing, selectPricingLevel } from '@antseed/protocol/token-pricing';

/** Token pricing for a service (USDC per million tokens). A cached-input price that is not set is the input price. */
export type ServicePricing = ServiceTokenPricing;

/** The token price a request is sent for. */
export interface SentPricing extends ServicePricing {
  /** It combines several providers' prices and one of them is flat, so the answer may be billed as flat prices are. */
  someFlat?: true;
}

export {
  isFreeUnitBillingModel,
  validateUnitBillingModelV1,
};

const textDecoder = new TextDecoder();

/**
 * A price as peer metadata carries it. Metadata encodes prices as float32;
 * this is the shortest decimal with the same float32 (0.7 stays 0.7, not
 * 0.699999988). A seller that bills, and a colony pool that pays its workers,
 * by this number and a buyer that reads it from the metadata price an answer
 * the same, to the base unit.
 */
export function announcedPrice(price: number): number {
  const single = Math.fround(price);
  if (!Number.isFinite(single)) return single;
  for (let digits = 1; digits <= 9; digits++) {
    const candidate = Number(single.toPrecision(digits));
    if (Math.fround(candidate) === single) return candidate;
  }
  return single;
}

/**
 * `pricing` at its announced prices (announcedPrice), every context tier included. An unset cached-input or
 * cache-write price stays unset, an explicit zero stays zero.
 */
export function announcedServicePricing<T extends ServicePricing>(pricing: T): T {
  const level = <L extends PricingLevel>(prices: L): L => ({
    ...prices,
    inputUsdPerMillion: announcedPrice(prices.inputUsdPerMillion),
    outputUsdPerMillion: announcedPrice(prices.outputUsdPerMillion),
    ...(prices.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: announcedPrice(prices.cachedInputUsdPerMillion) } : {}),
    ...(prices.cacheWriteUsdPerMillion !== undefined ? { cacheWriteUsdPerMillion: announcedPrice(prices.cacheWriteUsdPerMillion) } : {}),
  });
  return { ...level(pricing), ...(pricing.contextTiers !== undefined ? { contextTiers: pricing.contextTiers.map(level) } : {}) };
}

/**
 * The prices a seller announces for a service and bills it at. With cache-write prices or context tiers, those its
 * signature covers (`announcedServicePricing`); flat prices stay as configured.
 */
export function billedServicePricing<T extends ServicePricing>(pricing: T): T {
  return hasExtendedTokenPricing(pricing) ? announcedServicePricing(pricing) : pricing;
}

/** Estimate token count from raw bytes using tokenx (~95-98% accuracy). */
export function estimateTokensFromBytes(bytes: Uint8Array): number {
  const text = textDecoder.decode(bytes);
  return estimateTokenCount(text);
}

/** Bodies up to this size are estimated in full; larger ones from evenly spaced samples. */
const FULL_ESTIMATE_MAX_BYTES = 64 * 1024;
const SAMPLE_COUNT = 8;
const SAMPLE_BYTES = 8 * 1024;

/**
 * Estimate token count of a possibly large body with bounded CPU. Bodies over 64 KiB are estimated
 * from evenly spaced 8 KiB samples scaled to the full size: tokenx walks every character, and a seller
 * running it over multi-MB request bodies on the event loop spent about half its CPU there and stopped
 * accepting connections. Used for pre-request checks; a chat answer billed by estimate is counted in full.
 */
export function estimateTokensFromBytesSampled(bytes: Uint8Array): number {
  if (bytes.length <= FULL_ESTIMATE_MAX_BYTES) return estimateTokensFromBytes(bytes);
  const stride = Math.floor((bytes.length - SAMPLE_BYTES) / (SAMPLE_COUNT - 1));
  let sampledTokens = 0;
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    const start = i * stride;
    sampledTokens += estimateTokensFromBytes(bytes.subarray(start, start + SAMPLE_BYTES));
  }
  return Math.ceil((sampledTokens * bytes.length) / (SAMPLE_COUNT * SAMPLE_BYTES));
}

/** Estimate token count from a string using tokenx. */
export function estimateTokensFromText(text: string): number {
  return estimateTokenCount(text);
}

/**
 * What these tokens cost in USDC base units, before rounding (a price per
 * million tokens is base units per token): the one place token prices are
 * applied. Fresh and cached input are independent counts (never overlapping),
 * and cacheWriteInputTokens is the part of the fresh ones the upstream wrote
 * to its cache. All input together picks the context tier, whose prices then
 * apply to every token.
 */
function costBaseUnits(
  freshInputTokens: number,
  outputTokens: number,
  pricing: ServicePricing,
  cachedInputTokens = 0,
  cacheWriteInputTokens = 0,
): { baseUnits: number; hasWritePrice: boolean } {
  const level = selectPricingLevel(pricing, freshInputTokens + cachedInputTokens);
  const writePrice = level.cacheWriteUsdPerMillion ?? level.inputUsdPerMillion;
  const hasWritePrice = writePrice !== level.inputUsdPerMillion;
  // At one price they are not split, which could round the sum differently.
  const writes = hasWritePrice ? Math.max(0, Math.min(cacheWriteInputTokens, freshInputTokens)) : 0;
  const freshCost = (freshInputTokens - writes) * level.inputUsdPerMillion + writes * writePrice;
  const cachedCost = cachedInputTokens * (level.cachedInputUsdPerMillion ?? level.inputUsdPerMillion);
  const outputCost = outputTokens * level.outputUsdPerMillion;
  return { baseUnits: freshCost + cachedCost + outputCost, hasWritePrice };
}

/** What a request is billed, in USDC base units (6 decimals). */
export function computeCostUsdc(
  freshInputTokens: number,
  outputTokens: number,
  pricing: ServicePricing,
  cachedInputTokens = 0,
  cacheWriteInputTokens = 0,
): bigint {
  const { baseUnits, hasWritePrice } = costBaseUnits(freshInputTokens, outputTokens, pricing, cachedInputTokens, cacheWriteInputTokens);
  // Without a cache-write price the sum goes through USD, as older peers bill it: that can round half a unit down.
  return BigInt(Math.max(0, Math.round(hasWritePrice ? baseUnits : (baseUnits / 1_000_000) * 1_000_000)));
}

/** An estimated prompt can come out this many times larger once the upstream counts it. */
const PROMPT_ESTIMATE_TIER_MARGIN = 2;

/**
 * The most a request can cost when only its prompt estimate and its largest
 * output are known: all input at the dearest of the input, cached and
 * cache-write prices. With context tiers the prompt may come out larger than
 * its estimate, each level it could reach is priced for the most input that
 * falls under it, and the dearest counts.
 */
export function computeMaxCostUsdc(inputTokens: number, outputTokens: number, pricing: ServicePricing): bigint {
  const largestPrompt = pricing.contextTiers ? inputTokens * PROMPT_ESTIMATE_TIER_MARGIN : inputTokens;
  const tiers = pricing.contextTiers?.filter((tier) => largestPrompt > tier.aboveInputTokens) ?? [];
  let most = 0n;
  for (const [i, level] of [pricing, ...tiers].entries()) {
    // A level ends where the next one starts.
    const mostInput = tiers[i]?.aboveInputTokens ?? largestPrompt;
    const dearest = {
      inputUsdPerMillion: Math.max(level.inputUsdPerMillion, level.cachedInputUsdPerMillion ?? 0, level.cacheWriteUsdPerMillion ?? 0),
      outputUsdPerMillion: level.outputUsdPerMillion,
    };
    // Rounded up beside a cache-write price or tiers, so it is never below what the seller bills.
    const cost = hasExtendedTokenPricing(pricing)
      ? BigInt(Math.ceil(costBaseUnits(mostInput, outputTokens, dearest).baseUnits))
      : computeCostUsdc(mostInput, outputTokens, dearest);
    if (cost > most) most = cost;
  }
  return most;
}

/** Token counts as `parseResponseUsage` reads them: the input count includes its cached tokens. */
export interface UsageCounts {
  inputTokens: bigint | number;
  cachedInputTokens: bigint | number;
  outputTokens: bigint | number;
  /** The input beyond the cache hits; when absent, the input count less the cached one. */
  freshInputTokens?: bigint | number;
  /** The part of the fresh input written to the upstream's cache; absent when none was reported. */
  cacheWriteInputTokens?: bigint | number;
}

/**
 * USDC cost of token usage as `parseResponseUsage` (`UsageTally`) reads it, cached input and
 * cache writes at the service's prices for them: what a seller bills, what a buyer verifies and attributes, and what a colony
 * worker records as owed, so all of them agree on what an answer costs. Those counts always have
 * fresh = input − cached, so a worker's counts, which carry no fresh figure, price the same.
 */
export function computeUsageCostUsdc(usage: UsageCounts, pricing: ServicePricing): bigint {
  const input = BigInt(usage.inputTokens);
  const cached = BigInt(usage.cachedInputTokens);
  const fresh = usage.freshInputTokens !== undefined ? BigInt(usage.freshInputTokens) : input > cached ? input - cached : 0n;
  return computeCostUsdc(Number(fresh), Number(usage.outputTokens), pricing, Number(cached), Number(usage.cacheWriteInputTokens ?? 0));
}

/**
 * Estimate USDC cost from raw content bytes using tokenx token estimation.
 */
export function estimateCostFromBytes(
  inputBytes: Uint8Array,
  outputBytes: Uint8Array,
  pricing: ServicePricing,
): { cost: bigint; inputTokens: number; outputTokens: number } {
  const inputTokens = estimateTokensFromBytes(inputBytes);
  const outputTokens = estimateTokensFromBytes(outputBytes);
  const cost = computeCostUsdc(inputTokens, outputTokens, pricing);
  return { cost, inputTokens, outputTokens };
}
