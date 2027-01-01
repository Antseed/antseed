import type { PeerInfo } from '../types/peer.js';

/** Identifies the identity claims a peer announces, to match proofs with the claims they were made for; null when there are none. */
export function identityClaimsKey({ metadata }: PeerInfo): string | null {
  const { domains = [], github = [] } = metadata?.verifications ?? {};
  return domains.length + github.length === 0 ? null : JSON.stringify({ domains, github });
}
