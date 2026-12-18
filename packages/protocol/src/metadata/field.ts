import type { PeerMetadata, ProviderAnnouncement } from "../peer-metadata.js";
import { compareCodeUnits, type MetadataReader, type MetadataWriter } from "./wire.js";

export interface MetadataFieldContext {
  version: number;
  /** v12+ writes per-service entry counts as u16 instead of u8. */
  wideServiceCounts: boolean;
  /**
   * Ordering for signed service maps. Signing defaults to "legacy-locale"
   * (host `localeCompare`), while verification also tries "code-unit" (issue
   * #1678), "preserve" (JSON insertion order), and optional explicit locales.
   */
  serviceOrder?: "legacy-locale" | "code-unit" | "preserve";
  /** Prebuilt comparator when verifying against an explicit BCP-47 locale. */
  compareService?: (a: string, b: string) => number;
}

/**
 * Comparator for signed service-map entry order, selected by the field context.
 */
export function compareServiceNames(
  a: string,
  b: string,
  ctx: MetadataFieldContext,
): number {
  if (ctx.compareService) return ctx.compareService(a, b);
  if (ctx.serviceOrder === "preserve") return 0;
  return ctx.serviceOrder === "code-unit"
    ? compareCodeUnits(a, b)
    : a.localeCompare(b);
}

/**
 * One block of a provider entry. A metadata version is an ordered list of
 * these, so adding a field means writing a new module and listing it in a
 * new version file — existing versions keep their bytes.
 */
export interface ProviderField {
  /** The ProviderAnnouncement key this field carries, if any. */
  readonly key?: keyof ProviderAnnouncement;
  encode(writer: MetadataWriter, provider: ProviderAnnouncement, ctx: MetadataFieldContext): void;
  decode(reader: MetadataReader, provider: ProviderAnnouncement, ctx: MetadataFieldContext): void;
}

/** One peer-level block, written after every provider entry. */
export interface PeerField {
  /** The PeerMetadata keys this field carries. */
  readonly keys: ReadonlyArray<keyof PeerMetadata>;
  encode(writer: MetadataWriter, metadata: PeerMetadata, ctx: MetadataFieldContext): void;
  decode(reader: MetadataReader, metadata: PeerMetadata, ctx: MetadataFieldContext): void;
}
