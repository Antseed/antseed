// ── Buyer-side cost estimation using tokenx ──────────────────────────

import { estimateTokenCount } from 'tokenx';
import { countTokensFast } from './token-count.js';
import {
  isFreeUnitBillingModel,
  validateUnitBillingModelV1,
} from '@antseed/protocol/billing';

/** Token pricing for a service (USDC per million tokens). */
export interface ServicePricing {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** Price per million cached input tokens. Defaults to inputUsdPerMillion (no discount) if not set. */
  cachedInputUsdPerMillion?: number;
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

/** `pricing` at its announced prices (announcedPrice). An unset cached-input price stays unset, an explicit zero stays zero. */
export function announcedServicePricing<T extends ServicePricing>(pricing: T): T {
  return {
    ...pricing,
    inputUsdPerMillion: announcedPrice(pricing.inputUsdPerMillion),
    outputUsdPerMillion: announcedPrice(pricing.outputUsdPerMillion),
    ...(pricing.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: announcedPrice(pricing.cachedInputUsdPerMillion) } : {}),
  };
}

/** Estimate token count from raw bytes using tokenx (~95-98% accuracy). */
export function estimateTokensFromBytes(bytes: Uint8Array): number {
  const text = textDecoder.decode(bytes);
  return estimateTokenCount(text);
}

/**
 * `estimateTokensFromBytes` for checks on every request: several times faster, because tokenx on
 * multi-MB bodies took about half a seller's CPU, and numbers and white space count by their length
 * too (`countTokensFast`). It reads the whole body, because a sample can miss most of an uneven one.
 */
export function estimateTokensFromBytesFast(bytes: Uint8Array): number {
  return countTokensFast(textDecoder.decode(bytes));
}

/** Bodies up to this size are estimated in full; larger ones from evenly spaced samples. */
const FULL_ESTIMATE_MAX_BYTES = 64 * 1024;
const SAMPLE_COUNT = 8;
const SAMPLE_BYTES = 8 * 1024;

/**
 * Estimate token count of a possibly large body with bounded CPU. Bodies over 64 KiB are estimated
 * from evenly spaced 8 KiB samples scaled to the full size: tokenx walks every character, and a seller
 * running it over multi-MB request bodies on the event loop spent about half its CPU there and stopped
 * accepting connections. The samples can miss most of an uneven body, so a check on a request uses
 * `estimateTokensFromBytesFast`.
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
 * Compute USDC cost in base units (6 decimals) from token counts and pricing.
 * freshInputTokens and cachedInputTokens are independent counts (never overlapping),
 * so they are additive — no subtraction needed. This handles both OpenAI (where the
 * extraction layer splits prompt_tokens) and Anthropic (where input_tokens is fresh-only).
 */
export function computeCostUsdc(
  freshInputTokens: number,
  outputTokens: number,
  pricing: ServicePricing,
  cachedInputTokens = 0,
): bigint {
  const cachedPrice = pricing.cachedInputUsdPerMillion ?? pricing.inputUsdPerMillion;
  const freshCost = freshInputTokens * pricing.inputUsdPerMillion;
  const cachedCost = cachedInputTokens * cachedPrice;
  const outputCost = outputTokens * pricing.outputUsdPerMillion;
  const costUsd = (freshCost + cachedCost + outputCost) / 1_000_000;
  const costBaseUnits = Math.max(0, Math.round(costUsd * 1_000_000));
  return BigInt(costBaseUnits);
}

/** Token counts as `parseResponseUsage` reads them: the input count includes its cached tokens. */
export interface UsageCounts {
  inputTokens: bigint | number;
  cachedInputTokens: bigint | number;
  outputTokens: bigint | number;
  /** The input beyond the cache hits; when absent, the input count less the cached one. */
  freshInputTokens?: bigint | number;
}

/**
 * USDC cost of token usage as `parseResponseUsage` (`UsageTally`) reads it, cached input at the
 * service's cached price: what a seller bills, what a buyer verifies and attributes, and what a colony
 * worker records as owed, so all of them agree on what an answer costs. Those counts always have
 * fresh = input − cached, so a worker's counts, which carry no fresh figure, price the same.
 */
export function computeUsageCostUsdc(usage: UsageCounts, pricing: ServicePricing): bigint {
  const input = BigInt(usage.inputTokens);
  const cached = BigInt(usage.cachedInputTokens);
  const fresh = usage.freshInputTokens !== undefined ? BigInt(usage.freshInputTokens) : input > cached ? input - cached : 0n;
  return computeCostUsdc(Number(fresh), Number(usage.outputTokens), pricing, Number(cached));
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
