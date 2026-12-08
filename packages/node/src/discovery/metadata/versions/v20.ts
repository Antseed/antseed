import { defineMetadataVersion, type MetadataLayout } from "../define-version.js";
import { extendVocabulary } from "../vocabulary.js";
import { V19_LAYOUT } from "./v19.js";

/**
 * v20: per-service prompt-size limit and model quantization. Same blocks as
 * v19; service capabilities may now carry `maxPromptTokens` (the largest prompt
 * a seller accepts for the service, a policy limit distinct from `contextWindow`)
 * and `quantization` (the served model's weight precision/quantization label,
 * carried under the extensible capability flags byte). Older documents keep the
 * service and drop these fields.
 */
export const V20_LAYOUT: MetadataLayout = {
  ...V19_LAYOUT,
  vocabulary: extendVocabulary(V19_LAYOUT.vocabulary, {
    capabilityOptions: ["maxPromptTokens", "quantization"],
  }),
};

export const metadataV20 = defineMetadataVersion({
  version: 20,
  wideServiceCounts: true,
  servable: true,
  ...V20_LAYOUT,
});
