import { hasExtendedTokenPricing } from "@antseed/protocol/token-pricing";
import type { ContextPricingTier } from "../../peer-metadata.js";
import type { ProviderField } from "../field.js";
import { compareCodeUnits, type MetadataReader, type MetadataWriter } from "../wire.js";

const HAS_CACHE_WRITE = 1;
const HAS_CACHED_INPUT = 2;

/**
 * [count:1|2] then [serviceLen:1][service:N][flags:1][cacheWrite:f32]? [tierCount:1]
 * and per tier [aboveInputTokens:4][input:f32][output:f32][flags:1][cachedInput:f32]?[cacheWrite:f32]?
 *
 * The services priced by cache writes or context tiers, in code-unit order on every host. It adds to the prices
 * `servicePricingField` wrote, so it comes after that field. The flags say
 * which optional prices follow, so a price of 0 is not read as none.
 */
export const extendedTokenPricingField: ProviderField = {
  encode(writer, provider, ctx) {
    const entries = Object.entries(provider.servicePricing ?? {})
      .filter(([, pricing]) => hasExtendedTokenPricing(pricing))
      .sort(([a], [b]) => compareCodeUnits(a, b));
    writer.serviceEntryCount(entries.length, ctx.wideServiceCounts);
    for (const [service, { cacheWriteUsdPerMillion, contextTiers = [] }] of entries) {
      writer.utf8Wrapping(service);
      writeOptionalPrices(writer, { cacheWriteUsdPerMillion });
      writer.u8(contextTiers.length);
      for (const tier of contextTiers) {
        writer.u32(tier.aboveInputTokens);
        writer.f32(tier.inputUsdPerMillion);
        writer.f32(tier.outputUsdPerMillion);
        writeOptionalPrices(writer, tier);
      }
    }
  },
  decode(reader, provider, ctx) {
    const count = reader.serviceEntryCount(ctx.wideServiceCounts);
    for (let i = 0; i < count; i += 1) {
      const service = reader.utf8();
      const pricing = provider.servicePricing?.[service];
      if (!pricing || hasExtendedTokenPricing(pricing)) {
        throw new Error(`Extended token pricing names service "${service}", which has no price it can extend`);
      }
      const { cacheWriteUsdPerMillion, cachedInputUsdPerMillion } = readOptionalPrices(reader);
      const contextTiers: ContextPricingTier[] = [];
      const tierCount = reader.u8();
      if (cachedInputUsdPerMillion !== undefined || (cacheWriteUsdPerMillion === undefined && tierCount === 0)) {
        throw new Error(`Extended token pricing of service "${service}" repeats its cached-input price or adds none`);
      }
      for (let t = 0; t < tierCount; t += 1) {
        contextTiers.push({
          aboveInputTokens: reader.u32(),
          inputUsdPerMillion: reader.f32(),
          outputUsdPerMillion: reader.f32(),
          ...readOptionalPrices(reader),
        });
      }
      provider.servicePricing![service] = {
        ...pricing,
        ...(cacheWriteUsdPerMillion !== undefined ? { cacheWriteUsdPerMillion } : {}),
        ...(tierCount > 0 ? { contextTiers } : {}),
      };
    }
  },
};

type OptionalPrices = Pick<ContextPricingTier, "cachedInputUsdPerMillion" | "cacheWriteUsdPerMillion">;

/** [flags:1][cachedInput:f32]?[cacheWrite:f32]? */
function writeOptionalPrices(writer: MetadataWriter, prices: OptionalPrices): void {
  const { cachedInputUsdPerMillion: cached, cacheWriteUsdPerMillion: cacheWrite } = prices;
  writer.u8((cacheWrite !== undefined ? HAS_CACHE_WRITE : 0) | (cached !== undefined ? HAS_CACHED_INPUT : 0));
  if (cached !== undefined) writer.f32(cached);
  if (cacheWrite !== undefined) writer.f32(cacheWrite);
}

function readOptionalPrices(reader: MetadataReader): OptionalPrices {
  const flags = reader.u8();
  if (flags > (HAS_CACHE_WRITE | HAS_CACHED_INPUT)) throw new Error(`Invalid extended token pricing flags ${flags}`);
  return {
    ...(flags & HAS_CACHED_INPUT ? { cachedInputUsdPerMillion: reader.f32() } : {}),
    ...(flags & HAS_CACHE_WRITE ? { cacheWriteUsdPerMillion: reader.f32() } : {}),
  };
}
