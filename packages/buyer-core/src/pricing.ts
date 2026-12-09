// ── Buyer-side cost estimation using tokenx ──────────────────────────

import { estimateTokenCount } from 'tokenx';
import {
  isFreeUnitBillingModel,
  validateUnitBillingModelV1,
} from '@antseed/protocol/billing';
import type { TokenPricingUsdPerMillion } from '@antseed/protocol/peer-metadata';
import { computeTokenCostUsdc, estimateMaxTokenCostUsdc } from '@antseed/protocol/token-pricing';

/**
 * Token pricing for a service (USD per million tokens): input, output, the
 * cached and cache-write prices, and long-context tiers.
 */
export type ServicePricing = TokenPricingUsdPerMillion;
export type { ContextPricingTier, TokenPricingUsdPerMillion } from '@antseed/protocol/peer-metadata';

export {
  isFreeUnitBillingModel,
  validateUnitBillingModelV1,
};
export {
  DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE,
  MAX_CONTEXT_PRICING_TIERS,
  MAX_CONTEXT_TIER_THRESHOLD,
  MAX_TOKEN_USD_PER_MILLION,
  TokenPricingError,
  computeTokenCostUsdc,
  estimateMaxTokenCostUsdc,
  hasTokenPricingExtension,
  maxLevelPrices,
  normalizeTokenPricing,
  quantizeUsdPerMillion,
  selectPricingLevel,
  tryComputeTokenCostUsdc,
  validateTokenPricing,
  type BillableTokens,
  type MaxLevelPrices,
  type PricingLevel,
  type ValidateTokenPricingOptions,
} from '@antseed/protocol/token-pricing';

const textDecoder = new TextDecoder();

/** A token estimate as a count the pricing math accepts: a non-negative integer (0 for anything else). */
export function toTokenCount(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
}

/** Estimate token count from raw bytes using tokenx (~95-98% accuracy). */
export function estimateTokensFromBytes(bytes: Uint8Array): number {
  const text = textDecoder.decode(bytes);
  return toTokenCount(estimateTokenCount(text));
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
  return toTokenCount((sampledTokens * bytes.length) / (SAMPLE_COUNT * SAMPLE_BYTES));
}

/** Estimate token count from a string using tokenx. */
export function estimateTokensFromText(text: string): number {
  return toTokenCount(estimateTokenCount(text));
}

/**
 * Compute USDC cost in base units (6 decimals) from token counts and pricing,
 * where `freshInputTokens` includes any cache writes (priced at input).
 * freshInputTokens and cachedInputTokens are independent counts (never overlapping).
 *
 * @deprecated Use `computeTokenCostUsdc` (exact, with cache writes and context
 * tiers) or `tryComputeTokenCostUsdc`. This is
 * `computeTokenCostUsdc({ freshInputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens }, pricing)`.
 */
export function computeCostUsdc(
  freshInputTokens: number,
  outputTokens: number,
  pricing: ServicePricing,
  cachedInputTokens = 0,
): bigint {
  return computeTokenCostUsdc({ freshInputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens }, pricing);
}

/**
 * An upper bound on the USDC cost of raw content bytes, from tokenx token
 * estimates: every input token at the highest input-side price of the worst
 * level (`estimateMaxTokenCostUsdc`). `cost` is null when the pricing can't be
 * priced exactly.
 */
export function estimateCostFromBytes(
  inputBytes: Uint8Array,
  outputBytes: Uint8Array,
  pricing: ServicePricing,
): { cost: bigint | null; inputTokens: number; outputTokens: number } {
  const inputTokens = estimateTokensFromBytes(inputBytes);
  const outputTokens = estimateTokensFromBytes(outputBytes);
  const cost = estimateMaxTokenCostUsdc(inputTokens, outputTokens, pricing);
  return { cost, inputTokens, outputTokens };
}
