export * from './messages.js';
export * from './base64.js';
export * from './peer-id.js';
export * from './http.js';
export * from './framing.js';
export * from './request-codec.js';
export * from './json-codec.js';
export * from './payment-codec.js';
export * from './signatures.js';
export * from './connection-auth.js';
export * from './signing.js';
export * from './service-api.js';
export * from './routing.js';
export * from './irp.js';
export * from './billing.js';
export * from './capability.js';
export * from './peer-metadata.js';
export * from './peer-pricing.js';
export * from './connection-state.js';
export * from './worker-attribution.js';
export * from './colony-pool.js';
export * from './reasoning.js';
export { canonicalModelKey, findModelById, sameCanonicalModel } from './model-identity.js';
// Both signatures (SpendingAuth metadata, 2n) and peer-metadata (discovery
// records, 10) define METADATA_VERSION and encodeMetadata. The root export
// keeps the payments ones, matching @antseed/node's public API; use the
// ./peer-metadata and ./metadata-codec subpaths for the discovery symbols.
export { METADATA_VERSION } from './signatures.js';
export {
  appendMetadataSignature,
  decodeMetadata,
  encodeMetadataForSigning,
  findVerifiedMetadataBody,
  getMetadataCodec,
  hasFaithfulBinaryRepresentation,
  hasFaithfulUnitBillingPrices,
  metadataVersionIntroducing,
  negotiateMetadataVersion,
  SERVED_METADATA_VERSIONS,
  verifyAndDecodeMetadata,
  verifyAndDecodeMetadataBytes,
  verifyMetadataSignature,
  type MetadataEncodeOptions,
  type MetadataVersionCodec,
  type MetadataVocabulary,
  type MetadataVocabularyNameKind,
  type VerifyMetadataBytesOptions,
  type VerifyMetadataOptions,
} from './metadata/index.js';
