import type { PeerMetadata } from "./peer-metadata.js";

export type PeerEndpoint = { host: string; port: number };

export interface ResolvedMetadata {
  metadata: PeerMetadata;
  /** Exact wire bytes (`body || signature`) supplied by the seller when served as binary. */
  rawBytes?: Uint8Array;
}

export interface MetadataResolver {
  resolve(peer: PeerEndpoint): Promise<PeerMetadata | null>;
  /** Optional raw-bytes resolution preserving the seller's exact signed wire bytes. */
  resolveRaw?(peer: PeerEndpoint, requestedVersion?: number): Promise<ResolvedMetadata | null>;
}
