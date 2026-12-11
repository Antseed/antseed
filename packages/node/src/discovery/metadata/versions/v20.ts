import { defineMetadataVersion, insertBefore, type MetadataLayout } from "../define-version.js";
import { freeCachedInputField } from "../fields/free-cached-input.js";
import { serviceCategoriesField } from "../fields/service-categories.js";
import { V19_LAYOUT } from "./v19.js";

/**
 * v20: free cache hits. After the prices, each provider names the ones whose
 * cached-input price is announced as exactly 0. Older documents write that
 * price as 0 for "none" too, so buyers read it there as the input price.
 */
export const V20_LAYOUT: MetadataLayout = {
  ...V19_LAYOUT,
  providerFields: insertBefore(V19_LAYOUT.providerFields, serviceCategoriesField, freeCachedInputField),
};

export const metadataV20 = defineMetadataVersion({
  version: 20,
  wideServiceCounts: true,
  servable: true,
  ...V20_LAYOUT,
});
