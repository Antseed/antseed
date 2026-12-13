// ── Buyer-side cost estimation using tokenx ──────────────────────────

import { estimateTokenCount } from 'tokenx';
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
  return roundTokenSubtotal(sumTokenCosts(freshInputTokens, outputTokens, pricing, cachedInputTokens)) ?? 0n;
}

/** The token terms' sum in USD times one million (rates are per million tokens), before rounding. */
function sumTokenCosts(
  freshInputTokens: number,
  outputTokens: number,
  pricing: ServicePricing,
  cachedInputTokens = 0,
): number {
  const cachedPrice = pricing.cachedInputUsdPerMillion ?? pricing.inputUsdPerMillion;
  const freshCost = freshInputTokens * pricing.inputUsdPerMillion;
  const cachedCost = cachedInputTokens * cachedPrice;
  const outputCost = outputTokens * pricing.outputUsdPerMillion;
  return freshCost + cachedCost + outputCost;
}

/**
 * Round a `sumTokenCosts` subtotal to USDC base units; returns `null` when the
 * subtotal or rounded base-unit count is negative, non-finite, or exceeds safe
 * JavaScript integer precision.
 */
function roundTokenSubtotal(subtotal: number): bigint | null {
  if (!Number.isFinite(subtotal) || subtotal < 0) return null;
  const costUsd = subtotal / 1_000_000;
  const costBaseUnits = Math.round(costUsd * 1_000_000);
  if (!Number.isFinite(costBaseUnits) || !Number.isSafeInteger(costBaseUnits)) return null;
  return BigInt(Math.max(0, costBaseUnits));
}

/** Token counts as `parseResponseUsage` reads them: the input count includes its cached tokens. */
export interface UsageCounts {
  inputTokens: bigint | number;
  cachedInputTokens: bigint | number;
  outputTokens: bigint | number;
  /** The input beyond the cache hits; when absent, the input count less the cached one. */
  freshInputTokens?: bigint | number;
}

/** Maximum token count safely representable as an exact JavaScript integer. */
export const MAX_SAFE_TOKEN_COUNT = BigInt(Number.MAX_SAFE_INTEGER);

/** Reason why `priceUsageUsdc` rejected token counts or pricing arithmetic. */
export type PricedUsageInvalidReason = 'invalid_count' | 'invalid_pricing' | 'overflow';

/**
 * Priced token usage: either valid (with USDC cost in base units and whether
 * any count met a positive rate), or invalid/overflowed (`valid: false`) so
 * callers never mistake overflow or out-of-range counts for valid free usage.
 */
export type PricedUsage =
  | { valid: true; costUsdc: bigint; priced: boolean }
  | { valid: false; reason: PricedUsageInvalidReason; costUsdc: 0n; priced: false };

/** Clamp a token count to a non-negative integer BigInt; non-finite or non-positive numbers become 0n. */
function nonNegativeTokenCount(value: bigint | number): bigint {
  if (typeof value === 'bigint') return value > 0n ? value : 0n;
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.trunc(value));
}

/**
 * Fresh input tokens for `usage`: its explicit `freshInputTokens` when given,
 * otherwise `inputTokens` minus `cachedInputTokens`. Every count is clamped at
 * zero so negative values can neither reduce another component's cost nor
 * inflate fresh input.
 */
export function freshInputTokens(
  usage: Pick<UsageCounts, 'inputTokens' | 'cachedInputTokens' | 'freshInputTokens'>,
): bigint {
  if (usage.freshInputTokens !== undefined) {
    return nonNegativeTokenCount(usage.freshInputTokens);
  }
  const input = nonNegativeTokenCount(usage.inputTokens);
  const cached = nonNegativeTokenCount(usage.cachedInputTokens);
  return input > cached ? input - cached : 0n;
}

/** Validate a token count as a non-negative safe integer, distinguishing invalid values from overflow. */
function validateSafeTokenCount(
  value: bigint | number,
): { ok: true; value: number } | { ok: false; reason: 'invalid_count' | 'overflow' } {
  if (typeof value === 'bigint') {
    if (value < 0n) return { ok: false, reason: 'invalid_count' };
    if (value > MAX_SAFE_TOKEN_COUNT) return { ok: false, reason: 'overflow' };
    return { ok: true, value: Number(value) };
  }
  if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
    return { ok: false, reason: 'invalid_count' };
  }
  if (!Number.isSafeInteger(value)) {
    return { ok: false, reason: 'overflow' };
  }
  return { ok: true, value };
}

export function isValidTokenRate(rate: number): boolean {
  return Number.isFinite(rate) && rate >= 0;
}

/** Whether two `ServicePricing` snapshots carry identical token rate fields. */
export function sameServicePricing(a: ServicePricing | null | undefined, b: ServicePricing | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.inputUsdPerMillion === b.inputUsdPerMillion
    && a.outputUsdPerMillion === b.outputUsdPerMillion
    && a.cachedInputUsdPerMillion === b.cachedInputUsdPerMillion;
}

/** Whether two `ServicePricing` snapshots carry identical effective rates (treating unset cached rate as input rate). */
export function sameEffectiveServicePricing(a: ServicePricing | null | undefined, b: ServicePricing | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const aCached = a.cachedInputUsdPerMillion ?? a.inputUsdPerMillion;
  const bCached = b.cachedInputUsdPerMillion ?? b.inputUsdPerMillion;
  return a.inputUsdPerMillion === b.inputUsdPerMillion
    && a.outputUsdPerMillion === b.outputUsdPerMillion
    && aCached === bCached;
}

/**
 * Whether every token rate component of `quote` (input, output, and effective
 * cached input) is valid and at or below `ceiling`. Used to ensure a live 402
 * token quote can match or lower an announced rate, never raise it.
 */
export function isPricingWithinCeiling(quote: ServicePricing, ceiling: ServicePricing): boolean {
  const quoteCached = quote.cachedInputUsdPerMillion ?? quote.inputUsdPerMillion;
  const ceilingCached = ceiling.cachedInputUsdPerMillion ?? ceiling.inputUsdPerMillion;
  if (
    !isValidTokenRate(quote.inputUsdPerMillion)
    || !isValidTokenRate(quote.outputUsdPerMillion)
    || !isValidTokenRate(quoteCached)
    || !isValidTokenRate(ceiling.inputUsdPerMillion)
    || !isValidTokenRate(ceiling.outputUsdPerMillion)
    || !isValidTokenRate(ceilingCached)
  ) {
    return false;
  }
  return quote.inputUsdPerMillion <= ceiling.inputUsdPerMillion
    && quote.outputUsdPerMillion <= ceiling.outputUsdPerMillion
    && quoteCached <= ceilingCached;
}

/**
 * Clamp each token rate component of `quote` (input, output, and effective
 * cached input) to at most `ceiling`. Non-finite or negative quote components
 * fall back to `ceiling`.
 */
export function clampPricingToCeiling(quote: ServicePricing, ceiling: ServicePricing): ServicePricing {
  const clampRate = (rate: number, limit: number): number =>
    (isValidTokenRate(rate) ? Math.min(rate, limit) : limit);
  const input = clampRate(quote.inputUsdPerMillion, ceiling.inputUsdPerMillion);
  const output = clampRate(quote.outputUsdPerMillion, ceiling.outputUsdPerMillion);
  const ceilingCached = ceiling.cachedInputUsdPerMillion ?? ceiling.inputUsdPerMillion;
  const quoteCached = quote.cachedInputUsdPerMillion ?? quote.inputUsdPerMillion;
  const cached = clampRate(quoteCached, ceilingCached);
  const preserveCached = ceiling.cachedInputUsdPerMillion !== undefined || cached !== input;
  return {
    inputUsdPerMillion: input,
    outputUsdPerMillion: output,
    ...(preserveCached ? { cachedInputUsdPerMillion: cached } : {}),
  };
}

/**
 * Price token usage as `parseResponseUsage` (`UsageTally`) reads it, cached input at the
 * service's cached price, and say whether any token count met a positive rate (even if
 * `costUsdc` rounds to `0n`). Negative, non-finite, non-integer, or inconsistent
 * (`freshInputTokens > inputTokens`) counts return `{ valid: false, reason: 'invalid_count', ... }`;
 * invalid rates return `{ valid: false, reason: 'invalid_pricing', ... }`; and counts or
 * rounded subtotals exceeding safe JavaScript integer precision return
 * `{ valid: false, reason: 'overflow', ... }` — never indistinguishable from valid free usage.
 */
export function priceUsageUsdc(usage: UsageCounts, pricing: ServicePricing): PricedUsage {
  const cachedPrice = pricing.cachedInputUsdPerMillion ?? pricing.inputUsdPerMillion;
  if (
    !isValidTokenRate(pricing.inputUsdPerMillion)
    || !isValidTokenRate(pricing.outputUsdPerMillion)
    || !isValidTokenRate(cachedPrice)
  ) {
    return { valid: false, reason: 'invalid_pricing', costUsdc: 0n, priced: false };
  }
  const inputRes = validateSafeTokenCount(usage.inputTokens);
  if (!inputRes.ok) return { valid: false, reason: inputRes.reason, costUsdc: 0n, priced: false };
  const cachedRes = validateSafeTokenCount(usage.cachedInputTokens);
  if (!cachedRes.ok) return { valid: false, reason: cachedRes.reason, costUsdc: 0n, priced: false };
  const outputRes = validateSafeTokenCount(usage.outputTokens);
  if (!outputRes.ok) return { valid: false, reason: outputRes.reason, costUsdc: 0n, priced: false };

  let fresh: number;
  if (usage.freshInputTokens !== undefined) {
    const freshRes = validateSafeTokenCount(usage.freshInputTokens);
    if (!freshRes.ok) return { valid: false, reason: freshRes.reason, costUsdc: 0n, priced: false };
    if (freshRes.value > inputRes.value) {
      return { valid: false, reason: 'invalid_count', costUsdc: 0n, priced: false };
    }
    fresh = freshRes.value;
  } else {
    fresh = inputRes.value > cachedRes.value ? inputRes.value - cachedRes.value : 0;
  }

  const costUsdc = roundTokenSubtotal(sumTokenCosts(fresh, outputRes.value, pricing, cachedRes.value));
  if (costUsdc === null) {
    return { valid: false, reason: 'overflow', costUsdc: 0n, priced: false };
  }
  return {
    valid: true,
    costUsdc,
    priced: hasPricedTokens(fresh, outputRes.value, pricing, cachedRes.value),
  };
}

/**
 * USDC cost of token usage as `parseResponseUsage` (`UsageTally`) reads it, cached input at the
 * service's cached price: what a seller bills, what a buyer verifies and attributes, and what a colony
 * worker records as owed, so all of them agree on what an answer costs. Those counts always have
 * fresh = input − cached, so a worker's counts, which carry no fresh figure, price the same.
 */
export function computeUsageCostUsdc(usage: UsageCounts, pricing: ServicePricing): bigint {
  const priced = priceUsageUsdc(usage, pricing);
  return priced.valid ? priced.costUsdc : 0n;
}

/**
 * Whether any reported token count meets a positive rate. Priced tokens can
 * still round to zero base units on the buyer when the seller's configured
 * price exceeds 32-bit float precision (the announced decimal rounds down on
 * the buyer while the seller rounds up to one).
 */
export function hasPricedTokens(
  freshInputTokens: number,
  outputTokens: number,
  pricing: ServicePricing,
  cachedInputTokens = 0,
): boolean {
  const cachedPrice = pricing.cachedInputUsdPerMillion ?? pricing.inputUsdPerMillion;
  return (Number.isFinite(freshInputTokens) && freshInputTokens > 0
      && Number.isFinite(pricing.inputUsdPerMillion) && pricing.inputUsdPerMillion > 0)
    || (Number.isFinite(cachedInputTokens) && cachedInputTokens > 0
      && Number.isFinite(cachedPrice) && cachedPrice > 0)
    || (Number.isFinite(outputTokens) && outputTokens > 0
      && Number.isFinite(pricing.outputUsdPerMillion) && pricing.outputUsdPerMillion > 0);
}

/** Normalize a provider name for pricing and unit-model map lookups. */
export function normalizeProvider(provider: string): string {
  return provider.trim().toLowerCase();
}

/** Provider pricing entry accepted by `buildProviderPricingMaps`. */
export interface ProviderPricingMapEntry {
  defaults?: ServicePricing;
  services?: Record<string, ServicePricing>;
}

/**
 * Normalize provider keys and build unscoped `services`, `providerDefaults`,
 * and `providerServices` maps from provider pricing announcements, preserving
 * iteration order and last-write behavior for unscoped service names.
 */
export function buildProviderPricingMaps(
  entries: Record<string, ProviderPricingMapEntry> | undefined,
): {
  services: Record<string, ServicePricing>;
  providerDefaults: Record<string, ServicePricing>;
  providerServices: Record<string, Record<string, ServicePricing>>;
} {
  const services: Record<string, ServicePricing> = {};
  const providerDefaults: Record<string, ServicePricing> = {};
  const providerServices: Record<string, Record<string, ServicePricing>> = {};
  if (!entries) return { services, providerDefaults, providerServices };
  for (const [providerName, entry] of Object.entries(entries)) {
    const normalizedProvider = normalizeProvider(providerName);
    if (entry.defaults) {
      providerDefaults[normalizedProvider] = {
        inputUsdPerMillion: entry.defaults.inputUsdPerMillion,
        outputUsdPerMillion: entry.defaults.outputUsdPerMillion,
        ...(entry.defaults.cachedInputUsdPerMillion !== undefined
          ? { cachedInputUsdPerMillion: entry.defaults.cachedInputUsdPerMillion }
          : {}),
      };
    }
    if (entry.services) {
      const scoped: Record<string, ServicePricing> = {};
      for (const [serviceName, sp] of Object.entries(entry.services)) {
        const copy: ServicePricing = {
          inputUsdPerMillion: sp.inputUsdPerMillion,
          outputUsdPerMillion: sp.outputUsdPerMillion,
          ...(sp.cachedInputUsdPerMillion !== undefined
            ? { cachedInputUsdPerMillion: sp.cachedInputUsdPerMillion }
            : {}),
        };
        services[serviceName] = copy;
        scoped[serviceName] = copy;
      }
      if (Object.keys(scoped).length > 0) {
        providerServices[normalizedProvider] = scoped;
      }
    }
  }
  return { services, providerDefaults, providerServices };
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
