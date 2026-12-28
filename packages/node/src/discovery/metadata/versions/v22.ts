import { defineMetadataVersion, insertBefore, type MetadataLayout } from "../define-version.js";
import { extendedTokenPricingField } from "../fields/extended-token-pricing.js";
import { serviceCategoriesField } from "../fields/service-categories.js";
import { extendVocabulary } from "../vocabulary.js";
import { V20_LAYOUT } from "./v20.js";

/**
 * v22: cache-write prices and long-context price tiers, after the other
 * prices. Older documents leave such services out: their buyers would price
 * the answers lower than the seller bills them.
 */
export const V22_LAYOUT: MetadataLayout = {
  ...V20_LAYOUT,
  providerFields: insertBefore(V20_LAYOUT.providerFields, serviceCategoriesField, extendedTokenPricingField),
  vocabulary: extendVocabulary(V20_LAYOUT.vocabulary, { extendedTokenPricing: true }),
};

export const metadataV22 = defineMetadataVersion({
  version: 22,
  wideServiceCounts: true,
  servable: true,
  ...V22_LAYOUT,
});
