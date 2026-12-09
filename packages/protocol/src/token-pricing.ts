/**
 * Token pricing math both sides run on the same numbers: cache-write prices,
 * long-context price tiers, validation and the exact USDC cost of a request.
 *
 * Prices travel as f32 in discovery metadata, so every price is first rounded
 * to the f32 it travels as and then to whole µUSD per million tokens
 * (`quantizeUsdPerMillion`). Costs are summed in bigint and rounded once,
 * half up, to USDC base units (1e-6 USD). A buyer and a seller running this
 * code from the same counts and prices get bit-identical results.
 */
import type { ContextPricingTier, TokenPricingUsdPerMillion } from './peer-metadata.js';

/** Most long-context tiers one service may announce. */
export const MAX_CONTEXT_PRICING_TIERS = 4;
/** Largest tier threshold, in input tokens. Fits a u32. */
export const MAX_CONTEXT_TIER_THRESHOLD = 10_000_000;
/** Largest cache-write or tier price, in USD per million tokens. */
export const MAX_TOKEN_USD_PER_MILLION = 1_000_000;
/** With no cache-write cap of its own, a buyer caps the cache-write price at this multiple of its input cap. */
export const DEFAULT_CACHE_WRITE_CAP_INPUT_MULTIPLE = 2;

const MICRO_PER_UNIT = 1_000_000;
const HALF_BASE_UNIT = 500_000n;
const MICRO_PER_UNIT_BIG = 1_000_000n;

/** A price that can't be turned into exact µUSD, so no cost can be computed from it. */
export class TokenPricingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenPricingError';
  }
}

/** One price level after the fallbacks inside that level are applied. */
export interface PricingLevel {
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
  /** True when the level advertises its own cached price; `cached` is the level's input price otherwise. */
  advertisesCached: boolean;
  /** The selected tier's `aboveInputTokens`, or null for the base level. */
  aboveInputTokens: number | null;
}

/**
 * The highest price of each kind over all levels. `cached` and `cacheWrite`
 * count only the levels that advertise one, and are absent when none does.
 */
export interface MaxLevelPrices {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
}

/** Token counts a cost is computed from: independent, never overlapping. */
export interface BillableTokens {
  freshInputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
}

/**
 * µUSD per million tokens of the f32 the price travels as. Null when the price
 * is unusable: not a finite number, negative, too large for exact integer
 * math, or positive but below half a µUSD per million (it would bill as free).
 */
export function quantizeUsdPerMillion(p: number): bigint | null {
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0) return null;
  const travelled = Math.fround(p);
  if (!Number.isFinite(travelled)) return null;
  const micro = Math.round(travelled * MICRO_PER_UNIT);
  if (!Number.isSafeInteger(micro)) return null;
  if (p > 0 && micro === 0) return null;
  return BigInt(micro);
}

function sameF32(a: number, b: number): boolean {
  return Math.fround(a) === Math.fround(b);
}

function isTierObject(tier: unknown): tier is ContextPricingTier {
  return tier !== null && typeof tier === 'object' && !Array.isArray(tier);
}

/**
 * A copy with every cache-write price dropped that equals its level's input
 * price once both are f32, and `contextTiers` dropped when empty. Tier order
 * is kept, never sorted. Values that are not well formed are kept as they are,
 * so `validateTokenPricing` still sees them.
 */
export function normalizeTokenPricing(p: TokenPricingUsdPerMillion): TokenPricingUsdPerMillion {
  const out: TokenPricingUsdPerMillion = {
    inputUsdPerMillion: p.inputUsdPerMillion,
    outputUsdPerMillion: p.outputUsdPerMillion,
  };
  if (p.cachedInputUsdPerMillion !== undefined) out.cachedInputUsdPerMillion = p.cachedInputUsdPerMillion;
  if (p.cacheWriteUsdPerMillion !== undefined && !sameF32(p.cacheWriteUsdPerMillion, p.inputUsdPerMillion)) {
    out.cacheWriteUsdPerMillion = p.cacheWriteUsdPerMillion;
  }
  const tiers = p.contextTiers as unknown;
  if (Array.isArray(tiers)) {
    if (tiers.length > 0) {
      out.contextTiers = tiers.map((tier: unknown) => {
        if (!isTierObject(tier)) return tier as ContextPricingTier;
        const copy: ContextPricingTier = {
          aboveInputTokens: tier.aboveInputTokens,
          inputUsdPerMillion: tier.inputUsdPerMillion,
          outputUsdPerMillion: tier.outputUsdPerMillion,
        };
        if (tier.cachedInputUsdPerMillion !== undefined) copy.cachedInputUsdPerMillion = tier.cachedInputUsdPerMillion;
        if (tier.cacheWriteUsdPerMillion !== undefined && !sameF32(tier.cacheWriteUsdPerMillion, tier.inputUsdPerMillion)) {
          copy.cacheWriteUsdPerMillion = tier.cacheWriteUsdPerMillion;
        }
        return copy;
      });
    }
  } else if (tiers !== undefined) {
    out.contextTiers = tiers as readonly ContextPricingTier[];
  }
  return out;
}

/** True when the pricing carries a cache-write price or context tiers once normalised. */
export function hasTokenPricingExtension(p: TokenPricingUsdPerMillion | undefined): boolean {
  if (!p || typeof p !== 'object') return false;
  const normalized = normalizeTokenPricing(p);
  return normalized.cacheWriteUsdPerMillion !== undefined || normalized.contextTiers !== undefined;
}

function at(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

/** Problems with one price, or none. `bounded` applies `MAX_TOKEN_USD_PER_MILLION` (the new price fields). */
function priceProblem(value: unknown, where: string, bounded: boolean): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return `${where} must be a finite number >= 0`;
  }
  if (bounded && value > MAX_TOKEN_USD_PER_MILLION) {
    return `${where} must be at most ${MAX_TOKEN_USD_PER_MILLION}`;
  }
  if (quantizeUsdPerMillion(value) === null) {
    return `${where} must be 0 or at least 0.0000005 USD per million tokens, and small enough to price exactly`;
  }
  return null;
}

/**
 * Problems with a token pricing, empty when it is valid. `path` prefixes each
 * message. Rules:
 * - base input and output (and the base cached price when set) are finite,
 *   >= 0 and quantise;
 * - a cache-write price and every tier price is finite, >= 0, at most
 *   `MAX_TOKEN_USD_PER_MILLION` and quantises;
 * - `contextTiers`, when present, has 1 to `MAX_CONTEXT_PRICING_TIERS` tiers
 *   whose `aboveInputTokens` are safe integers from 1 to
 *   `MAX_CONTEXT_TIER_THRESHOLD`, strictly ascending;
 * - the cached price is at most the input price at every level (a cache-write
 *   price may exceed it);
 * - a cache-write price or tiers need a paid base level (input or output above 0).
 *
 * `options.allowBaseCachedAboveInput` skips only the base level's cached <= input
 * rule, for readers that accept it there as they always have (discovery
 * metadata, flat seller config). Tiers are always checked.
 */
export interface ValidateTokenPricingOptions {
  /** Skip only the base level's cached <= input rule. Every tier is still checked. */
  allowBaseCachedAboveInput?: boolean;
}

export function validateTokenPricing(
  p: TokenPricingUsdPerMillion,
  path: string,
  options: ValidateTokenPricingOptions = {},
): string[] {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return [`${path || 'pricing'} must be an object`];
  const problems: string[] = [];
  const push = (problem: string | null) => { if (problem) problems.push(problem); };

  push(priceProblem(p.inputUsdPerMillion, at(path, 'inputUsdPerMillion'), false));
  push(priceProblem(p.outputUsdPerMillion, at(path, 'outputUsdPerMillion'), false));
  if (p.cachedInputUsdPerMillion !== undefined && p.cachedInputUsdPerMillion !== null) {
    const problem = priceProblem(p.cachedInputUsdPerMillion, at(path, 'cachedInputUsdPerMillion'), false);
    push(problem);
    if (
      !problem
      && !options.allowBaseCachedAboveInput
      && typeof p.inputUsdPerMillion === 'number'
      && p.cachedInputUsdPerMillion > p.inputUsdPerMillion
    ) {
      problems.push(`${at(path, 'cachedInputUsdPerMillion')} must not exceed ${at(path, 'inputUsdPerMillion')}`);
    }
  }
  if (p.cacheWriteUsdPerMillion !== undefined) {
    push(priceProblem(p.cacheWriteUsdPerMillion, at(path, 'cacheWriteUsdPerMillion'), true));
  }

  const tiers = p.contextTiers as unknown;
  if (tiers !== undefined) {
    const tiersPath = at(path, 'contextTiers');
    if (!Array.isArray(tiers)) {
      problems.push(`${tiersPath} must be an array`);
    } else if (tiers.length === 0) {
      problems.push(`${tiersPath} must not be empty`);
    } else if (tiers.length > MAX_CONTEXT_PRICING_TIERS) {
      problems.push(`${tiersPath} must have at most ${MAX_CONTEXT_PRICING_TIERS} tiers`);
    } else {
      let previous: number | null = null;
      tiers.forEach((tier: unknown, index: number) => {
        const tierPath = `${tiersPath}[${index}]`;
        if (!isTierObject(tier)) {
          problems.push(`${tierPath} must be an object`);
          previous = null;
          return;
        }
        const threshold = tier.aboveInputTokens;
        if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > MAX_CONTEXT_TIER_THRESHOLD) {
          problems.push(`${tierPath}.aboveInputTokens must be an integer from 1 to ${MAX_CONTEXT_TIER_THRESHOLD}`);
          previous = null;
        } else {
          if (previous !== null && threshold <= previous) {
            problems.push(`${tierPath}.aboveInputTokens must be greater than the tier before it`);
          }
          previous = threshold;
        }
        const inputProblem = priceProblem(tier.inputUsdPerMillion, `${tierPath}.inputUsdPerMillion`, true);
        push(inputProblem);
        push(priceProblem(tier.outputUsdPerMillion, `${tierPath}.outputUsdPerMillion`, true));
        if (tier.cachedInputUsdPerMillion !== undefined) {
          const problem = priceProblem(tier.cachedInputUsdPerMillion, `${tierPath}.cachedInputUsdPerMillion`, true);
          push(problem);
          if (!problem && !inputProblem && tier.cachedInputUsdPerMillion > tier.inputUsdPerMillion) {
            problems.push(`${tierPath}.cachedInputUsdPerMillion must not exceed ${tierPath}.inputUsdPerMillion`);
          }
        }
        if (tier.cacheWriteUsdPerMillion !== undefined) {
          push(priceProblem(tier.cacheWriteUsdPerMillion, `${tierPath}.cacheWriteUsdPerMillion`, true));
        }
      });
    }
  }

  if (p.inputUsdPerMillion === 0 && p.outputUsdPerMillion === 0 && hasTokenPricingExtension(p)) {
    problems.push(`${path || 'pricing'} has a cache-write price or context tiers on a free base price; they need a paid base level`);
  }
  return problems;
}

function baseLevel(p: TokenPricingUsdPerMillion): PricingLevel {
  return {
    input: p.inputUsdPerMillion,
    output: p.outputUsdPerMillion,
    cached: p.cachedInputUsdPerMillion ?? p.inputUsdPerMillion,
    cacheWrite: p.cacheWriteUsdPerMillion ?? p.inputUsdPerMillion,
    advertisesCached: p.cachedInputUsdPerMillion != null,
    aboveInputTokens: null,
  };
}

function tierLevel(tier: ContextPricingTier): PricingLevel {
  return {
    input: tier.inputUsdPerMillion,
    output: tier.outputUsdPerMillion,
    cached: tier.cachedInputUsdPerMillion ?? tier.inputUsdPerMillion,
    cacheWrite: tier.cacheWriteUsdPerMillion ?? tier.inputUsdPerMillion,
    advertisesCached: tier.cachedInputUsdPerMillion != null,
    aboveInputTokens: tier.aboveInputTokens,
  };
}

function tiersOf(p: TokenPricingUsdPerMillion): readonly ContextPricingTier[] {
  return Array.isArray(p.contextTiers) ? p.contextTiers.filter(isTierObject) : [];
}

/**
 * The price level that prices every token of a request with this total input
 * (fresh + cache reads + cache writes): the highest tier whose
 * `aboveInputTokens` is strictly below it, else the base level. Cached and
 * cache-write prices fall back to the input price of the same level;
 * `advertisesCached` says whether the cached price is the level's own.
 */
export function selectPricingLevel(p: TokenPricingUsdPerMillion, totalInputTokens: number): PricingLevel {
  let selected: ContextPricingTier | null = null;
  for (const tier of tiersOf(p)) {
    if (totalInputTokens > tier.aboveInputTokens && (selected === null || tier.aboveInputTokens > selected.aboveInputTokens)) {
      selected = tier;
    }
  }
  return selected ? tierLevel(selected) : baseLevel(p);
}

/**
 * The highest input and output price over all levels, and the highest cached
 * and cache-write price over the levels that advertise one (absent when none
 * does). For caps and filters: a level that advertises no cached price is not
 * checked against a cached cap.
 */
export function maxLevelPrices(p: TokenPricingUsdPerMillion): MaxLevelPrices {
  const levels: Array<{ input: number; output: number; cached?: number; cacheWrite?: number }> = [
    { input: p.inputUsdPerMillion, output: p.outputUsdPerMillion, cached: p.cachedInputUsdPerMillion, cacheWrite: p.cacheWriteUsdPerMillion },
    ...tiersOf(p).map((tier) => ({
      input: tier.inputUsdPerMillion,
      output: tier.outputUsdPerMillion,
      cached: tier.cachedInputUsdPerMillion,
      cacheWrite: tier.cacheWriteUsdPerMillion,
    })),
  ];
  const result: MaxLevelPrices = {
    input: Math.max(...levels.map((level) => level.input)),
    output: Math.max(...levels.map((level) => level.output)),
  };
  const cached = levels.flatMap((level) => (level.cached != null ? [level.cached] : []));
  const cacheWrite = levels.flatMap((level) => (level.cacheWrite != null ? [level.cacheWrite] : []));
  if (cached.length > 0) result.cached = Math.max(...cached);
  if (cacheWrite.length > 0) result.cacheWrite = Math.max(...cacheWrite);
  return result;
}

function requireCount(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer, got ${String(value)}`);
  }
}

function requirePrice(value: number, name: string): bigint {
  const micro = quantizeUsdPerMillion(value);
  if (micro === null) throw new TokenPricingError(`${name} ${String(value)} can't be priced exactly`);
  return micro;
}

/**
 * The exact cost of a request in USDC base units. The level is selected from
 * T = fresh + cached + cacheWrite; every token is priced at that level and the
 * sum is rounded once, half up:
 * `(fresh·Pµ(input) + cached·Pµ(cached) + cacheWrite·Pµ(cacheWrite) + output·Pµ(output) + 500_000) / 1_000_000`.
 * Throws a `RangeError` on a count that isn't a non-negative safe integer, and
 * a `TokenPricingError` when a price of the selected level doesn't quantise.
 */
export function computeTokenCostUsdc(t: BillableTokens, p: TokenPricingUsdPerMillion): bigint {
  requireCount(t.freshInputTokens, 'freshInputTokens');
  requireCount(t.cachedInputTokens, 'cachedInputTokens');
  requireCount(t.cacheWriteInputTokens, 'cacheWriteInputTokens');
  requireCount(t.outputTokens, 'outputTokens');
  const totalInput = t.freshInputTokens + t.cachedInputTokens + t.cacheWriteInputTokens;
  requireCount(totalInput, 'total input tokens');
  const level = selectPricingLevel(p, totalInput);
  const sum = BigInt(t.freshInputTokens) * requirePrice(level.input, 'input price')
    + BigInt(t.cachedInputTokens) * requirePrice(level.cached, 'cached input price')
    + BigInt(t.cacheWriteInputTokens) * requirePrice(level.cacheWrite, 'cache-write price')
    + BigInt(t.outputTokens) * requirePrice(level.output, 'output price');
  return (sum + HALF_BASE_UNIT) / MICRO_PER_UNIT_BIG;
}

/** `computeTokenCostUsdc`, but null instead of throwing. */
export function tryComputeTokenCostUsdc(t: BillableTokens, p: TokenPricingUsdPerMillion): bigint | null {
  try {
    return computeTokenCostUsdc(t, p);
  } catch {
    return null;
  }
}

/**
 * An upper bound on a request's cost when only its total input and output are
 * known: every input token at the higher of the input and cache-write price of
 * the worst level, every output token at the highest output price. For flat
 * pricing without a cache-write price this is the exact cost priced at input.
 *
 * `maxReachableInputTokens` limits the levels considered to those a request
 * with at most that many input tokens can reach: the base level and every tier
 * with `maxReachableInputTokens > aboveInputTokens` (the strict `>` of level
 * selection). Omitted, or not a finite non-negative number, every level counts.
 *
 * Null when the counts aren't non-negative safe integers or a price of any
 * level doesn't quantise (the offer can't be priced).
 */
export function estimateMaxTokenCostUsdc(
  inputTokens: number,
  outputTokens: number,
  p: TokenPricingUsdPerMillion,
  maxReachableInputTokens?: number,
): bigint | null {
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0) return null;
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 0) return null;
  const bounded = typeof maxReachableInputTokens === 'number'
    && Number.isFinite(maxReachableInputTokens)
    && maxReachableInputTokens >= 0;
  let maxInput = 0n;
  let maxOutput = 0n;
  const levels = [
    { reachable: true, level: baseLevel(p) },
    ...tiersOf(p).map((tier) => ({
      reachable: !bounded || maxReachableInputTokens > tier.aboveInputTokens,
      level: tierLevel(tier),
    })),
  ];
  for (const { reachable, level } of levels) {
    const input = quantizeUsdPerMillion(level.input);
    const cacheWrite = quantizeUsdPerMillion(level.cacheWrite);
    const output = quantizeUsdPerMillion(level.output);
    if (input === null || cacheWrite === null || output === null) return null;
    if (!reachable) continue;
    if (input > maxInput) maxInput = input;
    if (cacheWrite > maxInput) maxInput = cacheWrite;
    if (output > maxOutput) maxOutput = output;
  }
  const sum = BigInt(inputTokens) * maxInput + BigInt(outputTokens) * maxOutput;
  return (sum + HALF_BASE_UNIT) / MICRO_PER_UNIT_BIG;
}
