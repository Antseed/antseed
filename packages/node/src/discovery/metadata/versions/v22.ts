import { defineMetadataVersion, type MetadataLayout } from "../define-version.js";
import { extendVocabulary } from "../vocabulary.js";
import { V20_LAYOUT } from "./v20.js";

/**
 * v22: `maxPromptTokens` and `quantization` in service capabilities. Older
 * documents keep the service and leave both out. v21 is taken by extended
 * token pricing: once that is merged, this extends `V21_LAYOUT` instead.
 */
export const V22_LAYOUT: MetadataLayout = {
  ...V20_LAYOUT,
  vocabulary: extendVocabulary(V20_LAYOUT.vocabulary, {
    capabilityOptions: ["maxPromptTokens", "quantization"],
  }),
};

export const metadataV22 = defineMetadataVersion({
  version: 22,
  wideServiceCounts: true,
  servable: true,
  ...V22_LAYOUT,
});
