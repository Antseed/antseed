/**
 * Signed peer metadata codec.
 *
 * Every metadata version lives in its own file under `versions/` and lists
 * the shared field modules from `fields/` it carries, in wire order. To add a
 * version: write the new field module, add `versions/vNN.ts` that extends the
 * previous layout, register it below, and bump METADATA_VERSION. Older
 * versions keep their bytes, so sellers can keep serving them to buyers that
 * have not upgraded (see `negotiateMetadataVersion`).
 */
import type { PeerMetadata } from "../peer-metadata.js";
import { LEGACY_METADATA_VERSION, METADATA_VERSION } from "../peer-metadata.js";
import type { MetadataEncodeOptions } from "./define-version.js";
import { hexToBytes } from "../../utils/hex.js";
import type { MetadataVersionCodec } from "./define-version.js";
import { withinVocabulary, type MetadataVocabularyNameKind } from "./vocabulary.js";
import { metadataV10 } from "./versions/v10.js";
import { metadataV11 } from "./versions/v11.js";
import { metadataV12 } from "./versions/v12.js";
import { metadataV13 } from "./versions/v13.js";
import { metadataV14 } from "./versions/v14.js";
import { metadataV15 } from "./versions/v15.js";
import { metadataV16 } from "./versions/v16.js";
import { metadataV17 } from "./versions/v17.js";
import { metadataV18 } from "./versions/v18.js";
import { metadataV19 } from "./versions/v19.js";
import { metadataV20 } from "./versions/v20.js";

export type { MetadataEncodeOptions, MetadataVersionCodec } from "./define-version.js";
export type { MetadataVocabulary, MetadataVocabularyNameKind } from "./vocabulary.js";

const CODECS = new Map<number, MetadataVersionCodec>(
  [metadataV10, metadataV11, metadataV12, metadataV13, metadataV14, metadataV15, metadataV16, metadataV17, metadataV18, metadataV19, metadataV20].map((codec) => [codec.version, codec]),
);

if (!CODECS.has(METADATA_VERSION)) {
  throw new Error(`No codec registered for METADATA_VERSION ${METADATA_VERSION}`);
}

export function getMetadataCodec(version: number): MetadataVersionCodec {
  const codec = CODECS.get(version);
  if (!codec) throw new Error(`Unsupported metadata version ${version}`);
  return codec;
}

/**
 * The oldest version whose vocabulary has `name` among its protocols, billing
 * units, capability options or match keys, or undefined when no version knows it.
 */
export function metadataVersionIntroducing(kind: MetadataVocabularyNameKind, name: string): number | undefined {
  const versions = [...CODECS.values()].sort((a, b) => a.version - b.version);
  return versions.find((codec) => (codec.vocabulary[kind] as ReadonlySet<string>).has(name))?.version;
}

/** Versions a seller signs on every refresh, oldest first. */
export const SERVED_METADATA_VERSIONS: readonly number[] = [...CODECS.values()]
  .filter((codec) => codec.servable && codec.version <= METADATA_VERSION)
  .map((codec) => codec.version)
  .sort((a, b) => a - b);

/**
 * The version a seller should answer with. `requested` is the newest version
 * the buyer understands, from the metadata version request header; buyers
 * that predate the header send nothing and get the legacy version.
 */
export function negotiateMetadataVersion(requested: number | undefined): number {
  const ceiling = requested === undefined || !Number.isSafeInteger(requested)
    ? LEGACY_METADATA_VERSION
    : Math.min(requested, METADATA_VERSION);
  let chosen = SERVED_METADATA_VERSIONS[0]!;
  for (const version of SERVED_METADATA_VERSIONS) {
    if (version <= ceiling) chosen = version;
  }
  return chosen;
}

/**
 * `metadata` without the services that need extended token pricing (a
 * cache-write price or long-context tiers): what a buyer older than v20 may
 * see. A provider whose listed services are all left out is dropped. The
 * result is no longer covered by the signature; it is for clients that do not
 * verify it, such as the relay's `/sellers` list.
 */
export function withoutExtendedTokenPricing(metadata: PeerMetadata): PeerMetadata {
  return withinVocabulary(metadata, { ...getMetadataCodec(METADATA_VERSION).vocabulary, extendedTokenPricing: false });
}

/** Signed bytes for `metadata`, laid out by its own `version`. */
export function encodeMetadataForSigning(metadata: PeerMetadata, options?: MetadataEncodeOptions): Uint8Array {
  return getMetadataCodec(metadata.version).encodeBody(metadata, options);
}

export function encodeMetadata(metadata: PeerMetadata): Uint8Array {
  const body = encodeMetadataForSigning(metadata);
  const signature = hexToBytes(metadata.signature);
  const result = new Uint8Array(body.length + signature.length);
  result.set(body, 0);
  result.set(signature, body.length);
  return result;
}

export function decodeMetadata(data: Uint8Array): PeerMetadata {
  if (data.length < 1) throw new Error("Truncated metadata buffer");
  return getMetadataCodec(data[0]!).decode(data);
}
