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
import {
  FREE_CACHED_INPUT_METADATA_VERSION,
  LEGACY_METADATA_VERSION,
  METADATA_VERSION,
  announcedPrice,
} from "../peer-metadata.js";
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
const MAX_UNIQUE_SIGNATURE_CHECKS = 32;
const MAX_PREFLIGHT_MAP_ENTRIES = 65_536;

/**
 * Full CLDR collation locale list for verifying legacy JSON-only relay snapshots
 * across arbitrary server locales without caller configuration. Deduplicated by
 * resulting sorted key order so ASCII maps incur zero extra encodes or hashes.
 */
const CLDR_LEGACY_VERIFICATION_LOCALES: readonly string[] = [
  "en-US", "zh-CN", "zh-TW", "zh-Hant-TW", "zh-Hant", "zh-HK",
  "zh-TW-u-co-stroke", "zh-CN-u-co-pinyin",
  "de-DE", "sv-SE", "tr-TR", "fr-FR", "es-ES", "da-DK", "nb-NO",
  "fi-FI", "pl-PL", "cs-CZ", "hu-HU", "lt-LT", "sk-SK", "ja-JP",
  "af", "am", "ar", "as", "az", "be", "bg", "bn", "bs", "ca", "cs", "cy",
  "da", "de", "de-AT", "dsb", "ee", "el", "en", "eo", "es", "et", "fa", "fi",
  "fil", "fo", "fr", "ga", "gl", "gu", "ha", "haw", "he", "hi", "hr", "hsb",
  "hu", "hy", "id", "ig", "is", "it", "ja", "ka", "kk", "kl", "km", "kn",
  "ko", "kok", "ky", "lkt", "ln", "lo", "lt", "lv", "mk", "ml", "mn", "mr",
  "ms", "mt", "my", "nb", "ne", "nl", "nn", "om", "or", "pa", "pl", "ps",
  "pt", "ro", "ru", "se", "si", "sk", "sl", "smn", "sq", "sr", "sv", "sw",
  "ta", "te", "th", "tk", "to", "tr", "ug", "uk", "ur", "uz", "vi", "wae",
  "wo", "xh", "yi", "yo", "zh", "zu",
];

let supportedBuiltinLocales: readonly string[] | null = null;
const BUILTIN_COLLATORS = new Map<string, Intl.Collator | null>();

function getSupportedBuiltinLocales(): readonly string[] {
  if (supportedBuiltinLocales) return supportedBuiltinLocales;
  try {
    supportedBuiltinLocales = Array.from(new Set(
      Intl.Collator.supportedLocalesOf(CLDR_LEGACY_VERIFICATION_LOCALES),
    ));
  } catch {
    supportedBuiltinLocales = CLDR_LEGACY_VERIFICATION_LOCALES;
  }
  return supportedBuiltinLocales;
}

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

/**
 * Returns true when every unit-billing component price in `metadata` survives
 * float32 wire encoding without changing decimal value. Defensively returns
 * false on malformed provider or billing structures.
 */
export function hasFaithfulUnitBillingPrices(metadata: PeerMetadata): boolean {
  if (!metadata || typeof metadata !== "object" || !Array.isArray(metadata.providers)) {
    return false;
  }
  for (const provider of metadata.providers) {
    if (!provider || typeof provider !== "object") return false;
    const models = provider.serviceUnitBillingModels;
    if (models === undefined) continue;
    if (!models || typeof models !== "object") return false;
    for (const protocolModels of Object.values(models)) {
      if (protocolModels === undefined) continue;
      if (!protocolModels || typeof protocolModels !== "object") return false;
      for (const model of Object.values(protocolModels)) {
        if (model === undefined) continue;
        if (!model || typeof model !== "object" || !Array.isArray(model.components)) return false;
        for (const component of model.components) {
          if (!component || typeof component !== "object") return false;
          if (
            typeof component.priceUsd !== "number"
            || !Number.isFinite(component.priceUsd)
            || component.priceUsd !== announcedPrice(component.priceUsd)
          ) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

function isFaithfulPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value === announcedPrice(value);
}

function isFaithfulTokenPricing(pricing: unknown, supportsFreeCachedInput: boolean): boolean {
  if (!pricing || typeof pricing !== "object") return false;
  const { inputUsdPerMillion, outputUsdPerMillion, cachedInputUsdPerMillion } = pricing as {
    inputUsdPerMillion?: unknown;
    outputUsdPerMillion?: unknown;
    cachedInputUsdPerMillion?: unknown;
  };
  if (!isFaithfulPrice(inputUsdPerMillion) || !isFaithfulPrice(outputUsdPerMillion)) {
    return false;
  }
  if (cachedInputUsdPerMillion !== undefined) {
    if (!isFaithfulPrice(cachedInputUsdPerMillion)) return false;
    // v10..v19 encode cachedInputUsdPerMillion=0 identically to unset, which decodes back as inputUsdPerMillion.
    if (!supportsFreeCachedInput && cachedInputUsdPerMillion === 0 && inputUsdPerMillion !== 0) {
      return false;
    }
  }
  return true;
}

/**
 * Returns false if wire encoding would truncate u16 load counters (e.g.
 * maxConcurrency 65536 wrapping to 0), alter token or unit-billing prices
 * through float32 rounding, or drop an explicit zero cached-input price on v<20.
 * Defensively returns false on malformed shapes.
 */
export function hasFaithfulBinaryRepresentation(metadata: PeerMetadata): boolean {
  if (
    !metadata
    || typeof metadata !== "object"
    || typeof metadata.version !== "number"
    || !Number.isInteger(metadata.version)
    || !Array.isArray(metadata.providers)
  ) {
    return false;
  }
  const supportsFreeCachedInput = metadata.version >= FREE_CACHED_INPUT_METADATA_VERSION;
  for (const provider of metadata.providers) {
    if (!provider || typeof provider !== "object") return false;
    if (
      !Number.isInteger(provider.maxConcurrency)
      || provider.maxConcurrency < 1
      || provider.maxConcurrency > 0xffff
    ) {
      return false;
    }
    if (
      !Number.isInteger(provider.currentLoad)
      || provider.currentLoad < 0
      || provider.currentLoad > 0xffff
    ) {
      return false;
    }
    if (!isFaithfulTokenPricing(provider.defaultPricing, supportsFreeCachedInput)) {
      return false;
    }
    if (provider.servicePricing !== undefined) {
      if (!provider.servicePricing || typeof provider.servicePricing !== "object") return false;
      for (const pricing of Object.values(provider.servicePricing)) {
        if (!isFaithfulTokenPricing(pricing, supportsFreeCachedInput)) {
          return false;
        }
      }
    }
  }
  if (metadata.offerings !== undefined) {
    if (!Array.isArray(metadata.offerings) || metadata.offerings.length > 0xffff) {
      return false;
    }
    for (const offering of metadata.offerings) {
      if (!offering || typeof offering !== "object") return false;
      if (!offering.pricing || typeof offering.pricing !== "object") return false;
      if (!isFaithfulPrice(offering.pricing.pricePerUnit)) return false;
      if (offering.services !== undefined) {
        if (!Array.isArray(offering.services) || offering.services.length > 0xff) return false;
      }
    }
  }
  return hasFaithfulUnitBillingPrices(metadata);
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
 * True lower-bound byte preflight plus separate structural work cap.
 * Counts only bytes guaranteed to survive field normalization unchanged (trimmed
 * optional profile fields, fixed header, services, and servicePricing) so valid
 * documents at exact `maxBytes` are never rejected before `MetadataWriter`.
 */
function exceedsMetadataByteBudget(
  metadata: PeerMetadata,
  maxBodyBytes: number,
): boolean {
  if (maxBodyBytes < 1) return true;
  let minBytes = 1 + 20 + 1 + (typeof metadata.region === "string" ? metadata.region.length : 0) + 8 + 1;
  if (minBytes > maxBodyBytes) return true;

  if (typeof metadata.displayName === "string") {
    const trimmed = metadata.displayName.trim();
    minBytes += trimmed.length > 0 ? 2 + trimmed.length : 1;
    if (minBytes > maxBodyBytes) return true;
  }
  if (typeof metadata.publicAddress === "string") {
    const trimmed = metadata.publicAddress.trim();
    minBytes += trimmed.length > 0 ? 2 + trimmed.length : 1;
    if (minBytes > maxBodyBytes) return true;
  }

  let mapEntries = 0;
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
      const keys = Object.keys(provider.servicePricing);
      mapEntries += keys.length;
      if (mapEntries > MAX_PREFLIGHT_MAP_ENTRIES) return true;
      minBytes += 1;
      for (const key of keys) {
        minBytes += 1 + key.length + 12;
        if (minBytes > maxBodyBytes) return true;
      }
    }
    for (const map of [
      provider.serviceCategories,
      provider.serviceApiProtocols,
      provider.serviceUnitBillingModels,
      provider.serviceCapabilities,
      provider.serviceHealth,
      provider.servicePerformance,
    ]) {
      if (map && typeof map === "object") {
        mapEntries += Object.keys(map).length;
        if (mapEntries > MAX_PREFLIGHT_MAP_ENTRIES) return true;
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
 * locales, and the supported CLDR ICU locale set — deduplicated by resulting
 * sorted key order and bounded by the shared body-plus-signature byte budget.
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
  if (exceedsMetadataByteBudget(metadata, maxBodyBytes)) {
    return null;
  }

  const keySets = collectLocaleSortedKeySets(metadata, codec);
  const seenOrders = new Set<string>();
  let uniqueChecks = 0;

  const tryCandidate = (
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
      body = codec.encodeBody(metadata, {
        maxBodyBytes,
        ...(cmp ? { compareService: cmp } : { serviceOrder: "preserve" }),
      });
    } catch (err) {
      if (err instanceof MetadataSizeLimitError) return "oversize";
      throw err;
    }
    if (body.length > maxBodyBytes) return "oversize";
    uniqueChecks += 1;
    return verifySignature(metadata.peerId, signature, body) ? body : "miss";
  };

  const first = tryCandidate((a, b) => a.localeCompare(b));
  if (first instanceof Uint8Array) return first;
  if (first === "oversize" || keySets.length === 0) return null;

  for (const cmp of [compareCodeUnits, null]) {
    if (uniqueChecks >= MAX_UNIQUE_SIGNATURE_CHECKS) return null;
    const outcome = tryCandidate(cmp);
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
        const outcome = tryCandidate((a, b) => collator.compare(a, b));
        if (outcome instanceof Uint8Array) return outcome;
        if (outcome === "oversize") return null;
      } catch {
        // Ignore invalid locale tags and continue trying remaining candidates.
      }
    }
  }

  for (const locale of getSupportedBuiltinLocales()) {
    if (uniqueChecks >= MAX_UNIQUE_SIGNATURE_CHECKS) return null;
    const collator = getBuiltinCollator(locale);
    if (!collator) continue;
    const outcome = tryCandidate((a, b) => collator.compare(a, b));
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
