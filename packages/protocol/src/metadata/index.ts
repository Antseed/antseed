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
import { bytesToHex, hexToBytes, verifySignature } from "../signing.js";
import { SIGNATURE_LENGTH } from "./wire.js";
import type { MetadataVersionCodec } from "./define-version.js";
import type { MetadataVocabularyNameKind } from "./vocabulary.js";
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
export { MetadataReader, MetadataWriter, serviceMap } from "./wire.js";
export { freeCachedInputField } from "./fields/free-cached-input.js";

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

/** Signed bytes for `metadata`, laid out by its own `version`. */
export function encodeMetadataForSigning(metadata: PeerMetadata, options?: MetadataEncodeOptions): Uint8Array {
  return getMetadataCodec(metadata.version).encodeBody(metadata, options);
}

export function appendMetadataSignature(body: Uint8Array, signature: Uint8Array): Uint8Array {
  const result = new Uint8Array(body.length + signature.length);
  result.set(body, 0);
  result.set(signature, body.length);
  return result;
}

export function encodeMetadata(metadata: PeerMetadata): Uint8Array {
  return appendMetadataSignature(encodeMetadataForSigning(metadata), hexToBytes(metadata.signature));
}

export function decodeMetadata(data: Uint8Array): PeerMetadata {
  if (data.length < 1) throw new Error("Truncated metadata buffer");
  return getMetadataCodec(data[0]!).decode(data);
}

const PEER_ID_HEX_REGEX = /^[0-9a-f]{40}$/i;
const METADATA_SIG_HEX_REGEX = /^[0-9a-f]{130}$/i;
const MAX_RAW_METADATA_BYTES = 256 * 1024;
const MAX_LEGACY_VERIFICATION_LOCALES = 8;

export interface VerifyMetadataOptions {
  /** Bounded list of explicit BCP-47 locales to try when verifying legacy JSON-only snapshots. */
  legacyLocales?: readonly string[];
}

/**
 * Reconstructs signed bytes from JSON, trying host-locale order, code-unit order
 * (issue #1678), preserved JSON key insertion order, and any bounded caller-supplied
 * legacy locales, returning the first body that passes secp256k1 ecrecover.
 */
export function findVerifiedMetadataBody(
  metadata: PeerMetadata,
  signature: Uint8Array,
  options?: VerifyMetadataOptions,
): Uint8Array | null {
  const candidates: Array<MetadataEncodeOptions | undefined> = [
    undefined,
    { serviceOrder: "code-unit" },
    { serviceOrder: "preserve" },
  ];
  for (const candidate of candidates) {
    const body = encodeMetadataForSigning(metadata, candidate);
    if (verifySignature(metadata.peerId, signature, body)) {
      return body;
    }
  }
  const locales = options?.legacyLocales;
  if (locales && locales.length > 0) {
    const limit = Math.min(locales.length, MAX_LEGACY_VERIFICATION_LOCALES);
    for (let i = 0; i < limit; i++) {
      const locale = locales[i];
      if (typeof locale !== "string" || locale.length === 0) continue;
      try {
        const body = encodeMetadataForSigning(metadata, { locale });
        if (verifySignature(metadata.peerId, signature, body)) {
          return body;
        }
      } catch {
        // Ignore invalid locale tags and continue trying remaining candidates.
      }
    }
  }
  return null;
}

function verifySignedMetadataBody(
  metadata: PeerMetadata,
  options?: VerifyMetadataOptions,
): { body: Uint8Array; signature: Uint8Array } | null {
  if (!metadata || typeof metadata !== "object") return null;
  if (typeof metadata.peerId !== "string" || !PEER_ID_HEX_REGEX.test(metadata.peerId)) return null;
  if (typeof metadata.signature !== "string" || !METADATA_SIG_HEX_REGEX.test(metadata.signature)) return null;
  if (typeof metadata.version !== "number" || !Number.isInteger(metadata.version)) return null;
  if (typeof metadata.region !== "string") return null;
  if (typeof metadata.timestamp !== "number" || !Number.isSafeInteger(metadata.timestamp) || metadata.timestamp < 0) {
    return null;
  }
  if (!Array.isArray(metadata.providers) || metadata.providers.length > 255) return null;

  try {
    const signature = hexToBytes(metadata.signature);
    const body = findVerifiedMetadataBody(metadata, signature, options);
    return body ? { body, signature } : null;
  } catch {
    return null;
  }
}

export function verifyMetadataSignature(
  metadata: PeerMetadata,
  options?: VerifyMetadataOptions,
): boolean {
  return verifySignedMetadataBody(metadata, options) !== null;
}

export function verifyAndDecodeMetadata(
  metadata: PeerMetadata,
  options?: VerifyMetadataOptions,
): PeerMetadata | null {
  const verified = verifySignedMetadataBody(metadata, options);
  if (!verified) return null;
  try {
    return decodeMetadata(appendMetadataSignature(verified.body, verified.signature));
  } catch {
    return null;
  }
}

/**
 * Verifies the secp256k1 signature directly over exact wire bytes (`body || sig`)
 * without re-encoding, so verification never depends on host or browser locale.
 */
export function verifyAndDecodeMetadataBytes(data: Uint8Array): PeerMetadata | null {
  if (!(data instanceof Uint8Array) || data.length <= SIGNATURE_LENGTH || data.length > MAX_RAW_METADATA_BYTES) {
    return null;
  }
  try {
    const body = data.subarray(0, data.length - SIGNATURE_LENGTH);
    const signature = data.subarray(data.length - SIGNATURE_LENGTH);
    const decoded = decodeMetadata(data);
    if (decoded.signature !== bytesToHex(signature)) return null;
    if (!verifySignature(decoded.peerId, signature, body)) return null;
    return decoded;
  } catch {
    return null;
  }
}
