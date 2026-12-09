import type { ContextPricingTier, ProviderAnnouncement, TokenPricingUsdPerMillion } from "../../peer-metadata.js";
import {
  MAX_CONTEXT_PRICING_TIERS,
  MAX_CONTEXT_TIER_THRESHOLD,
  hasTokenPricingExtension,
  normalizeTokenPricing,
  validateTokenPricing,
} from "@antseed/protocol/token-pricing";
import type { ProviderField } from "../field.js";
import { compareCodeUnits, type MetadataReader } from "../wire.js";

const HAS_CACHE_WRITE = 1 << 0;
const HAS_TIERS = 1 << 1;
const PRESENCE_MASK = HAS_CACHE_WRITE | HAS_TIERS;

const TIER_HAS_CACHED = 1 << 0;
const TIER_HAS_CACHE_WRITE = 1 << 1;
const TIER_PRESENCE_MASK = TIER_HAS_CACHED | TIER_HAS_CACHE_WRITE;

/**
 * Longest service name an entry may carry, in UTF-8 bytes. The same number as
 * `MAX_SERVICE_NAME_LENGTH` in `metadata-validator.ts`, which this module can't
 * import without an import cycle (`metadata-golden.test.ts` checks they match).
 */
export const MAX_TOKEN_PRICING_EXT_SERVICE_NAME_BYTES = 64;

const textEncoder = new TextEncoder();

function readPrice(reader: MetadataReader, what: string): number {
  const value = reader.f32();
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Token pricing extension ${what} must be a finite number >= 0, got ${value}`);
  }
  return value;
}

function sameF32(a: number, b: number): boolean {
  return Math.fround(a) === Math.fround(b);
}

/**
 * v20 cache-write prices and long-context tiers of the services whose pricing
 * has them. It carries no key of its own: it adds `cacheWriteUsdPerMillion`
 * and `contextTiers` to the `servicePricing` entries `servicePricingField`
 * already wrote, so it must come after that field.
 *
 * [count:2] then, in code-unit order of the service name:
 * [serviceLen:1][service:N][presence:1]
 * [cacheWrite:f32]?                       presence bit0
 * [tierCount:1]?                          presence bit1, 1..MAX_CONTEXT_PRICING_TIERS
 *   [aboveInputTokens:u32][tierPresence:1][input:f32][output:f32]
 *   [cached:f32]?                         tierPresence bit0
 *   [cacheWrite:f32]?                     tierPresence bit1
 *
 * Decoding refuses the whole document on unknown presence bits, a tier count
 * or threshold out of range, thresholds not strictly ascending, a negative or
 * non-finite price, names out of order or too long, an entry for a service
 * without service pricing or not listed in a non-empty `services`, an entry on
 * a free base price, a cache-write price equal to its level's input price, and
 * a tier whose cached price exceeds its input price.
 */
export const serviceTokenPricingExtField: ProviderField = {
  encode(writer, provider, ctx) {
    // Always code-unit order, whatever order the older service maps use.
    const entries = Object.entries(provider.servicePricing ?? {})
      .filter(([, pricing]) => hasTokenPricingExtension(pricing))
      .sort(([a], [b]) => compareCodeUnits(a, b));
    writer.serviceEntryCount(entries.length, ctx.wideServiceCounts);
    for (const [service, raw] of entries) {
      const pricing = normalizeTokenPricing(raw);
      const problems = validateTokenPricing(pricing, `servicePricing.${service}`);
      if (problems.length > 0) throw new Error(`Invalid extended token pricing: ${problems.join("; ")}`);
      const nameBytes = textEncoder.encode(service).length;
      if (nameBytes > MAX_TOKEN_PRICING_EXT_SERVICE_NAME_BYTES) {
        throw new Error(`Service name "${service}" is ${nameBytes} bytes, over ${MAX_TOKEN_PRICING_EXT_SERVICE_NAME_BYTES}`);
      }
      writer.utf8(service);
      const tiers = pricing.contextTiers ?? [];
      let presence = 0;
      if (pricing.cacheWriteUsdPerMillion !== undefined) presence |= HAS_CACHE_WRITE;
      if (tiers.length > 0) presence |= HAS_TIERS;
      writer.u8(presence);
      if (pricing.cacheWriteUsdPerMillion !== undefined) writer.f32(pricing.cacheWriteUsdPerMillion);
      if (tiers.length > 0) {
        writer.u8(tiers.length);
        for (const tier of tiers) {
          writer.u32(tier.aboveInputTokens);
          let tierPresence = 0;
          if (tier.cachedInputUsdPerMillion !== undefined) tierPresence |= TIER_HAS_CACHED;
          if (tier.cacheWriteUsdPerMillion !== undefined) tierPresence |= TIER_HAS_CACHE_WRITE;
          writer.u8(tierPresence);
          writer.f32(tier.inputUsdPerMillion);
          writer.f32(tier.outputUsdPerMillion);
          if (tier.cachedInputUsdPerMillion !== undefined) writer.f32(tier.cachedInputUsdPerMillion);
          if (tier.cacheWriteUsdPerMillion !== undefined) writer.f32(tier.cacheWriteUsdPerMillion);
        }
      }
    }
  },

  decode(reader, provider, ctx) {
    const count = reader.serviceEntryCount(ctx.wideServiceCounts);
    let previous: string | null = null;
    for (let i = 0; i < count; i += 1) {
      const service = readServiceName(reader);
      if (previous !== null && compareCodeUnits(previous, service) >= 0) {
        throw new Error("Token pricing extension services must be in strictly ascending code-unit order");
      }
      previous = service;
      const pricing = servicePricingOf(provider, service);

      const presence = reader.u8();
      if (presence === 0 || (presence & ~PRESENCE_MASK) !== 0) {
        throw new Error(`Invalid token pricing extension presence 0x${presence.toString(16)} for "${service}"`);
      }
      if (presence & HAS_CACHE_WRITE) {
        const cacheWrite = readPrice(reader, "cache-write price");
        if (sameF32(cacheWrite, pricing.inputUsdPerMillion)) {
          throw new Error(`Token pricing extension for "${service}" repeats the input price as its cache-write price`);
        }
        pricing.cacheWriteUsdPerMillion = cacheWrite;
      }
      if (presence & HAS_TIERS) pricing.contextTiers = readTiers(reader, service);
    }
  },
};

function readServiceName(reader: MetadataReader): string {
  const before = reader.offset;
  const service = reader.utf8();
  const nameBytes = reader.offset - before - 1;
  if (nameBytes > MAX_TOKEN_PRICING_EXT_SERVICE_NAME_BYTES) {
    throw new Error(`Token pricing extension service name is ${nameBytes} bytes, over ${MAX_TOKEN_PRICING_EXT_SERVICE_NAME_BYTES}`);
  }
  return service;
}

/** The decoded base pricing an entry extends, after the D11 and D12 checks. */
function servicePricingOf(provider: ProviderAnnouncement, service: string): TokenPricingUsdPerMillion {
  const pricing = provider.servicePricing && Object.prototype.hasOwnProperty.call(provider.servicePricing, service)
    ? provider.servicePricing[service]
    : undefined;
  if (!pricing) throw new Error(`Token pricing extension for "${service}", which has no service pricing`);
  if (provider.services.length === 0 || !provider.services.includes(service)) {
    throw new Error(`Token pricing extension for "${service}", which the provider does not list`);
  }
  if (pricing.inputUsdPerMillion === 0 && pricing.outputUsdPerMillion === 0) {
    throw new Error(`Token pricing extension for "${service}" on a free base price`);
  }
  return pricing;
}

function readTiers(reader: MetadataReader, service: string): ContextPricingTier[] {
  const tierCount = reader.u8();
  if (tierCount === 0 || tierCount > MAX_CONTEXT_PRICING_TIERS) {
    throw new Error(`Token pricing extension for "${service}" has ${tierCount} tiers; 1 to ${MAX_CONTEXT_PRICING_TIERS} are allowed`);
  }
  const tiers: ContextPricingTier[] = [];
  let previousThreshold = 0;
  for (let t = 0; t < tierCount; t += 1) {
    const aboveInputTokens = reader.u32();
    if (aboveInputTokens < 1 || aboveInputTokens > MAX_CONTEXT_TIER_THRESHOLD) {
      throw new Error(`Context tier threshold ${aboveInputTokens} for "${service}" is outside 1..${MAX_CONTEXT_TIER_THRESHOLD}`);
    }
    if (aboveInputTokens <= previousThreshold) {
      throw new Error(`Context tier thresholds for "${service}" must be strictly ascending`);
    }
    previousThreshold = aboveInputTokens;
    const tierPresence = reader.u8();
    if ((tierPresence & ~TIER_PRESENCE_MASK) !== 0) {
      throw new Error(`Invalid context tier presence 0x${tierPresence.toString(16)} for "${service}"`);
    }
    const tier: ContextPricingTier = {
      aboveInputTokens,
      inputUsdPerMillion: readPrice(reader, "tier input price"),
      outputUsdPerMillion: readPrice(reader, "tier output price"),
    };
    if (tierPresence & TIER_HAS_CACHED) {
      const cached = readPrice(reader, "tier cached price");
      if (cached > tier.inputUsdPerMillion) {
        throw new Error(`Context tier for "${service}" prices cached input above its input`);
      }
      tier.cachedInputUsdPerMillion = cached;
    }
    if (tierPresence & TIER_HAS_CACHE_WRITE) {
      const cacheWrite = readPrice(reader, "tier cache-write price");
      if (sameF32(cacheWrite, tier.inputUsdPerMillion)) {
        throw new Error(`Context tier for "${service}" repeats its input price as its cache-write price`);
      }
      tier.cacheWriteUsdPerMillion = cacheWrite;
    }
    tiers.push(tier);
  }
  return tiers;
}
