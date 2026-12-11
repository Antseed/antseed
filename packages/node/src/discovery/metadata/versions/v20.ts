import { DATA_SERVICE_PROTOCOLS } from "../../peer-metadata.js";
import { defineMetadataVersion, type MetadataLayout } from "../define-version.js";
import { extendVocabulary } from "../vocabulary.js";
import { V19_LAYOUT } from "./v19.js";

/**
 * v20: data services. Same blocks as v19; documents may now name the
 * `http-402` protocol. Data services bill `completed_requests`, a unit
 * every served version already knows.
 */
export const V20_LAYOUT: MetadataLayout = {
  ...V19_LAYOUT,
  vocabulary: extendVocabulary(V19_LAYOUT.vocabulary, {
    protocols: DATA_SERVICE_PROTOCOLS,
  }),
};

export const metadataV20 = defineMetadataVersion({
  version: 20,
  wideServiceCounts: true,
  servable: true,
  ...V20_LAYOUT,
});
