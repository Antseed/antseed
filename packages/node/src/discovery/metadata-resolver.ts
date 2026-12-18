import type { PeerMetadata } from "./peer-metadata.js";

export type PeerEndpoint = { host: string; port: number };

export interface ResolvedMetadata {
  metadata: PeerMetadata;
  /** Exact wire bytes (`body || signature`) supplied by the seller when served as binary. */
  rawBytes?: Uint8Array;
}

export interface ResolveRawOptions {
  /** Request exact binary wire bytes via `Accept: application/octet-stream, application/json`. */
  preferBinary?: boolean;
}

export type ResolveRawDetailedResult =
  | { status: "ok"; resolved: ResolvedMetadata }
  | { status: "rate-limited"; retryAfterMs: number }
  | { status: "failed" };

export interface MetadataResolver {
  resolve(peer: PeerEndpoint): Promise<PeerMetadata | null>;
  /** Optional raw-bytes resolution preserving the seller's exact signed wire bytes when requested. */
  resolveRaw?(
    peer: PeerEndpoint,
    requestedVersion?: number,
    options?: ResolveRawOptions,
  ): Promise<ResolvedMetadata | null>;
  /** Optional detailed resolution that preserves HTTP 429 Retry-After delays for callers. */
  resolveRawDetailed?(
    peer: PeerEndpoint,
    requestedVersion?: number,
    options?: ResolveRawOptions,
  ): Promise<ResolveRawDetailedResult>;
}
