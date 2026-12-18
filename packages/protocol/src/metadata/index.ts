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
import {
  MetadataSizeLimitError,
  SIGNATURE_LENGTH,
  compareCodeUnits,
} from "./wire.js";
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
const MAX_UNIQUE_SIGNATURE_CHECKS = 16;
const DEFAULT_LEGACY_VERIFICATION_LOCALES: readonly string[] = [
  "en-US", "de-DE", "sv-SE", "tr-TR", "fr-FR", "es-ES", "da-DK", "nb-NO",
  "fi-FI", "pl-PL", "cs-CZ", "hu-HU", "lt-LT", "sk-SK", "ja-JP", "zh-CN",
];
const BUILTIN_COLLATORS = new Map<string, Intl.Collator | null>();

function getBuiltinCollator(locale: string): Intl.Collator | null {
  if (BUILTIN_COLLATORS.has(locale)) return BUILTIN_COLLATORS.get(locale) ?? null;
  let collator: Intl.Collator | null = null;
  try {
    collator = new Intl.Collator(locale);
  } catch {
    collator = null;
  }
  BUILTIN_COLLATORS.set(locale, collator);
  return collator;
}

export interface VerifyMetadataBytesOptions {
  /** Maximum accepted wire byte length (`body + signature`). Defaults to 256 KiB. */
  maxBytes?: number;
}

export interface VerifyMetadataOptions {
  /** Bounded list of explicit BCP-47 locales to try when verifying legacy JSON-only snapshots. */
  legacyLocales?: readonly string[];
  /** Maximum accepted body-plus-signature byte length. Defaults to 256 KiB. */
  maxBytes?: number;
}

/**
 * Cheap pre-check that rejects oversized JSON documents before sorting large nested maps
 * or running repeated encodings. Only counts strict lower-bound sizes for fields carried by
 * `codec` so unsigned extra JSON fields do not cause false rejections.
 */
function exceedsMetadataByteBudget(
  metadata: PeerMetadata,
  codec: MetadataVersionCodec,
  maxBodyBytes: number,
): boolean {
  if (maxBodyBytes < 1) return true;
  let minBytes = 1 + 20 + 1 + (typeof metadata.region === "string" ? metadata.region.length : 0) + 8 + 1;
  if (minBytes > maxBodyBytes) return true;

  if (typeof metadata.displayName === "string") {
    minBytes += metadata.displayName.length;
    if (minBytes > maxBodyBytes) return true;
  }
  if (typeof metadata.publicAddress === "string") {
    minBytes += metadata.publicAddress.length;
    if (minBytes > maxBodyBytes) return true;
  }
  if (Array.isArray(metadata.capabilities)) {
    for (const cap of metadata.capabilities) {
      minBytes += 1 + (typeof cap === "string" ? cap.length : 0);
      if (minBytes > maxBodyBytes) return true;
    }
  }
  if (Array.isArray(metadata.offerings)) {
    for (const offering of metadata.offerings) {
      minBytes += 2
        + (typeof offering?.name === "string" ? offering.name.length : 0)
        + (typeof offering?.description === "string" ? offering.description.length : 0);
      if (minBytes > maxBodyBytes) return true;
    }
  }
  const domains = metadata.verifications?.domains;
  if (Array.isArray(domains)) {
    for (const entry of domains) {
      minBytes += 2 + (typeof entry?.domain === "string" ? entry.domain.length : 0);
      if (minBytes > maxBodyBytes) return true;
    }
  }
  const github = metadata.verifications?.github;
  if (Array.isArray(github)) {
    for (const entry of github) {
      minBytes += 2
        + (typeof entry?.username === "string" ? entry.username.length : 0)
        + (typeof entry?.repository === "string" ? entry.repository.length : 0);
      if (minBytes > maxBodyBytes) return true;
    }
  }

  for (const provider of metadata.providers) {
    if (!provider || typeof provider !== "object") continue;
    minBytes += 1 + (typeof provider.provider === "string" ? provider.provider.length : 0) + 12 + 4;
    if (minBytes > maxBodyBytes) return true;

    if (Array.isArray(provider.services)) {
      minBytes += 1;
      for (const service of provider.services) {
        minBytes += 1 + (typeof service === "string" ? service.length : 0);
        if (minBytes > maxBodyBytes) return true;
      }
    }
    if (provider.servicePricing && typeof provider.servicePricing === "object") {
      minBytes += 1;
      for (const key of Object.keys(provider.servicePricing)) {
        minBytes += 1 + key.length + 12;
        if (minBytes > maxBodyBytes) return true;
      }
    }
    if (codec.carriesProviderField("serviceCategories") && provider.serviceCategories && typeof provider.serviceCategories === "object") {
      minBytes += 1;
      for (const [key, cats] of Object.entries(provider.serviceCategories)) {
        minBytes += 2 + key.length;
        if (Array.isArray(cats)) {
          for (const cat of cats) {
            minBytes += 1 + (typeof cat === "string" ? cat.length : 0);
            if (minBytes > maxBodyBytes) return true;
          }
        }
        if (minBytes > maxBodyBytes) return true;
      }
    }
    if (codec.carriesProviderField("serviceApiProtocols") && provider.serviceApiProtocols && typeof provider.serviceApiProtocols === "object") {
      minBytes += 1;
      for (const [key, protocols] of Object.entries(provider.serviceApiProtocols)) {
        minBytes += 2 + key.length + (Array.isArray(protocols) ? protocols.length : 0);
        if (minBytes > maxBodyBytes) return true;
      }
    }
    if (codec.carriesProviderField("serviceUnitBillingModels") && provider.serviceUnitBillingModels && typeof provider.serviceUnitBillingModels === "object") {
      minBytes += 1;
      for (const [key, protocolModels] of Object.entries(provider.serviceUnitBillingModels)) {
        if (!protocolModels || typeof protocolModels !== "object") continue;
        for (const model of Object.values(protocolModels)) {
          if (!model || typeof model !== "object") continue;
          const components = Array.isArray(model.components) ? model.components : [];
          minBytes += 4 + key.length + components.length * 6;
          if (minBytes > maxBodyBytes) return true;
        }
      }
    }
    if (codec.carriesProviderField("serviceCapabilities") && provider.serviceCapabilities && typeof provider.serviceCapabilities === "object") {
      minBytes += 1;
      for (const key of Object.keys(provider.serviceCapabilities)) {
        minBytes += 2 + key.length;
        if (minBytes > maxBodyBytes) return true;
      }
    }
    if (codec.carriesProviderField("serviceHealth") && provider.serviceHealth && typeof provider.serviceHealth === "object") {
      minBytes += 1;
      for (const [key, health] of Object.entries(provider.serviceHealth)) {
        minBytes += 2 + key.length + (typeof health?.reason === "string" ? health.reason.length : 0);
        if (minBytes > maxBodyBytes) return true;
      }
    }
    if (codec.carriesProviderField("servicePerformance") && provider.servicePerformance && typeof provider.servicePerformance === "object") {
      minBytes += 1;
      for (const key of Object.keys(provider.servicePerformance)) {
        minBytes += 1 + key.length + 8;
        if (minBytes > maxBodyBytes) return true;
      }
    }
  }
  return false;
}

function collectLocaleSortedKeySets(metadata: PeerMetadata, codec: MetadataVersionCodec): string[][] {
  const keySets: string[][] = [];
  for (const provider of metadata.providers) {
    if (!provider || typeof provider !== "object") continue;
    const maps: Array<Record<string, unknown> | undefined> = [
      provider.servicePricing,
      codec.carriesProviderField("serviceCategories") ? provider.serviceCategories : undefined,
      codec.carriesProviderField("serviceApiProtocols") ? provider.serviceApiProtocols : undefined,
      codec.carriesProviderField("serviceUnitBillingModels") ? provider.serviceUnitBillingModels : undefined,
    ];
    for (const map of maps) {
      if (!map || typeof map !== "object") continue;
      const keys = Object.keys(map);
      if (keys.length >= 2) keySets.push(keys);
    }
  }
  return keySets;
}

/**
 * Reconstructs signed bytes from JSON, trying host-locale order, code-unit order
 * (issue #1678), preserved JSON key insertion order, any caller-supplied legacy
 * locales, and common server ICU locales — deduplicated by resulting key order
 * and bounded by the shared body-plus-signature byte budget.
 */
export function findVerifiedMetadataBody(
  metadata: PeerMetadata,
  signature: Uint8Array,
  options?: VerifyMetadataOptions,
): Uint8Array | null {
  const maxBytes = options?.maxBytes ?? MAX_RAW_METADATA_BYTES;
  const maxBodyBytes = maxBytes - SIGNATURE_LENGTH;
  let codec: MetadataVersionCodec;
  try {
    codec = getMetadataCodec(metadata.version);
  } catch {
    return null;
  }
  if (exceedsMetadataByteBudget(metadata, codec, maxBodyBytes)) {
    return null;
  }

  const keySets = collectLocaleSortedKeySets(metadata, codec);
  const seenOrders = new Set<string>();
  let uniqueChecks = 0;

  const tryCandidate = (
    encodeOptions: MetadataEncodeOptions,
    cmp: ((a: string, b: string) => number) | null,
  ): Uint8Array | "miss" | "skip" | "oversize" => {
    if (keySets.length > 0) {
      const orderKey = keySets
        .map((keys) => (cmp ? [...keys].sort(cmp) : keys).join("\0"))
        .join("\x01");
      if (seenOrders.has(orderKey)) return "skip";
      seenOrders.add(orderKey);
    }
    let body: Uint8Array;
    try {
      body = codec.encodeBody(metadata, { ...encodeOptions, maxBodyBytes });
    } catch (err) {
      if (err instanceof MetadataSizeLimitError) return "oversize";
      throw err;
    }
    if (body.length > maxBodyBytes) return "oversize";
    uniqueChecks += 1;
    return verifySignature(metadata.peerId, signature, body) ? body : "miss";
  };

  const first = tryCandidate({}, (a, b) => a.localeCompare(b));
  if (first instanceof Uint8Array) return first;
  if (first === "oversize" || keySets.length === 0) return null;

  const staticCandidates: Array<{
    options: MetadataEncodeOptions;
    cmp: ((a: string, b: string) => number) | null;
  }> = [
    { options: { serviceOrder: "code-unit" }, cmp: compareCodeUnits },
    { options: { serviceOrder: "preserve" }, cmp: null },
  ];
  for (const candidate of staticCandidates) {
    if (uniqueChecks >= MAX_UNIQUE_SIGNATURE_CHECKS) return null;
    const outcome = tryCandidate(candidate.options, candidate.cmp);
    if (outcome instanceof Uint8Array) return outcome;
    if (outcome === "oversize") return null;
  }

  const callerLocales = options?.legacyLocales;
  if (callerLocales && callerLocales.length > 0) {
    const limit = Math.min(callerLocales.length, MAX_LEGACY_VERIFICATION_LOCALES);
    for (let i = 0; i < limit; i++) {
      if (uniqueChecks >= MAX_UNIQUE_SIGNATURE_CHECKS) return null;
      const locale = callerLocales[i];
      if (typeof locale !== "string" || locale.length === 0) continue;
      try {
        const collator = new Intl.Collator(locale);
        const cmp = (a: string, b: string) => collator.compare(a, b);
        const outcome = tryCandidate({ compareService: cmp }, cmp);
        if (outcome instanceof Uint8Array) return outcome;
        if (outcome === "oversize") return null;
      } catch {
        // Ignore invalid locale tags and continue trying remaining candidates.
      }
    }
  }

  for (const locale of DEFAULT_LEGACY_VERIFICATION_LOCALES) {
    if (uniqueChecks >= MAX_UNIQUE_SIGNATURE_CHECKS) return null;
    const collator = getBuiltinCollator(locale);
    if (!collator) continue;
    const cmp = (a: string, b: string) => collator.compare(a, b);
    const outcome = tryCandidate({ compareService: cmp }, cmp);
    if (outcome instanceof Uint8Array) return outcome;
    if (outcome === "oversize") return null;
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
export function verifyAndDecodeMetadataBytes(
  data: Uint8Array,
  options?: VerifyMetadataBytesOptions,
): PeerMetadata | null {
  const maxBytes = options?.maxBytes ?? MAX_RAW_METADATA_BYTES;
  if (!(data instanceof Uint8Array) || data.length <= SIGNATURE_LENGTH || data.length > maxBytes) {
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
