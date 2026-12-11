import { compareServiceNames, type ProviderField } from "../field.js";

/**
 * [defaultFree:1][count:1|2] then [serviceLen:1][service:N]...
 *
 * The pricing blocks write a cached-input price of 0 for "none announced"
 * too, which buyers read as the input price. This block names the prices
 * whose cached input is announced as exactly 0 (the default's, and each
 * service price's), so free cache hits are signed as free.
 */
export const freeCachedInputField: ProviderField = {
  encode(writer, provider, ctx) {
    writer.u8(provider.defaultPricing.cachedInputUsdPerMillion === 0 ? 1 : 0);
    const services = Object.entries(provider.servicePricing ?? {})
      .filter(([, pricing]) => pricing.cachedInputUsdPerMillion === 0)
      .map(([service]) => service)
      .sort((a, b) => compareServiceNames(a, b, ctx));
    writer.serviceEntryCount(services.length, ctx.wideServiceCounts);
    for (const service of services) writer.utf8Wrapping(service);
  },
  decode(reader, provider, ctx) {
    const defaultFree = reader.u8();
    if (defaultFree > 1) throw new Error(`Invalid free cached input flag ${defaultFree}`);
    if (defaultFree === 1 && provider.defaultPricing.cachedInputUsdPerMillion !== undefined) {
      throw new Error("Free cached input flags a default price that announces a cached-input price");
    }
    if (defaultFree === 1) provider.defaultPricing = { ...provider.defaultPricing, cachedInputUsdPerMillion: 0 };
    const count = reader.serviceEntryCount(ctx.wideServiceCounts);
    for (let i = 0; i < count; i += 1) {
      const service = reader.utf8();
      const pricing = provider.servicePricing?.[service];
      // Only a price whose cached-input slot read as none can be the one announced free (once).
      if (!pricing || pricing.cachedInputUsdPerMillion !== undefined) {
        throw new Error(`Free cached input names service "${service}", which has no price it can mark free`);
      }
      provider.servicePricing![service] = { ...pricing, cachedInputUsdPerMillion: 0 };
    }
  },
};
