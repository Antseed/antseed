import { DATA_SERVICE_PROTOCOLS } from "../../peer-metadata.js";
import { defineMetadataVersion, type MetadataLayout } from "../define-version.js";
import { extendVocabulary } from "../vocabulary.js";
import { V20_LAYOUT } from "./v20.js";

/**
 * v21: data services. Same blocks as v20; documents may now name the
 * `http-402` protocol. Data services bill `completed_requests`, a unit
 * every served version already knows.
 */
export const V21_LAYOUT: MetadataLayout = {
  ...V20_LAYOUT,
  vocabulary: extendVocabulary(V20_LAYOUT.vocabulary, {
    protocols: DATA_SERVICE_PROTOCOLS,
  }),
};

export const metadataV21 = defineMetadataVersion({
  version: 21,
  wideServiceCounts: true,
  servable: true,
  ...V21_LAYOUT,
});
