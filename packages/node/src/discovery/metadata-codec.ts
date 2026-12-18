// Moved to @antseed/protocol; re-exported for compatibility.
export {
  decodeMetadata,
  encodeMetadata,
  encodeMetadataForSigning,
  findVerifiedMetadataBody,
  getMetadataCodec,
  metadataVersionIntroducing,
  negotiateMetadataVersion,
  SERVED_METADATA_VERSIONS,
  serviceMap,
  verifyAndDecodeMetadata,
  verifyAndDecodeMetadataBytes,
  verifyMetadataSignature,
  type MetadataEncodeOptions,
  type MetadataVersionCodec,
  type MetadataVocabulary,
  type MetadataVocabularyNameKind,
} from "@antseed/protocol/metadata-codec";
