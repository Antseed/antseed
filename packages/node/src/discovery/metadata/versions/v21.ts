import { defineMetadataVersion, type MetadataLayout } from "../define-version.js";
import { extendVocabulary } from "../vocabulary.js";
import { V20_LAYOUT } from "./v20.js";

/**
 * v21: `maxPromptTokens` and `quantization` in service capabilities. Older
 * documents keep the service and leave both out.
 */
export const V21_LAYOUT: MetadataLayout = {
  ...V20_LAYOUT,
  vocabulary: extendVocabulary(V20_LAYOUT.vocabulary, {
    capabilityOptions: ["maxPromptTokens", "quantization"],
  }),
};

export const metadataV21 = defineMetadataVersion({
  version: 21,
  wideServiceCounts: true,
  servable: true,
  ...V21_LAYOUT,
});
