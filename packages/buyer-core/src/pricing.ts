// ── Buyer-side cost estimation using tokenx ──────────────────────────

import { estimateTokenCount } from 'tokenx';
import {
  isFreeUnitBillingModel,
  validateUnitBillingModelV1,
  type UnitBillingModelV1,
} from '@antseed/protocol/billing';
import { announcedPrice } from '@antseed/protocol/peer-metadata';

/** Token pricing for a service (USDC per million tokens). */
export interface ServicePricing {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** Price per million cached input tokens. Defaults to inputUsdPerMillion (no discount) if not set. */
  cachedInputUsdPerMillion?: number;
}

export {
  announcedPrice,
  isFreeUnitBillingModel,
  validateUnitBillingModelV1,
};

const textDecoder = new TextDecoder();

/** `pricing` at its announced prices (announcedPrice). An unset cached-input price stays unset, an explicit zero stays zero. */
export function announcedServicePricing<T extends ServicePricing>(pricing: T): T {
  return {
    ...pricing,
    inputUsdPerMillion: announcedPrice(pricing.inputUsdPerMillion),
    outputUsdPerMillion: announcedPrice(pricing.outputUsdPerMillion),
    ...(pricing.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: announcedPrice(pricing.cachedInputUsdPerMillion) } : {}),
  };
}

/** `model` with each component's price normalized to its announced float32-exact decimal (announcedPrice). */
export function announcedUnitBillingModel(model: UnitBillingModelV1): UnitBillingModelV1 {
  return {
    ...model,
    components: model.components.map((component) => (
      component && typeof component === 'object' && typeof component.priceUsd === 'number'
        ? { ...component, priceUsd: announcedPrice(component.priceUsd) }
        : component
    )),
  };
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
