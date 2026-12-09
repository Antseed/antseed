import { defineMetadataVersion, insertBefore, type MetadataLayout } from "../define-version.js";
import { providerLoadField } from "../fields/provider-basics.js";
import { serviceTokenPricingExtField } from "../fields/service-token-pricing-ext.js";
import { extendVocabulary } from "../vocabulary.js";
import { V19_LAYOUT } from "./v19.js";

/**
 * v20: cache-write prices and long-context price tiers. A new provider block
 * adds `cacheWriteUsdPerMillion` and `contextTiers` to the service pricing of
 * listed services. Older documents leave out every service that has them.
 */
export const V20_LAYOUT: MetadataLayout = {
  providerFields: insertBefore(V19_LAYOUT.providerFields, providerLoadField, serviceTokenPricingExtField),
  peerFields: V19_LAYOUT.peerFields,
  vocabulary: extendVocabulary(V19_LAYOUT.vocabulary, { extendedTokenPricing: true }),
};

export const metadataV20 = defineMetadataVersion({
  version: 20,
  wideServiceCounts: true,
  servable: true,
  ...V20_LAYOUT,
});
