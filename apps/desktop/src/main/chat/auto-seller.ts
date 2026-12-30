/**
 * The seller an Auto chat expects to answer. The chat asks the gateway to
 * prefer it (`x-antseed-prefer-peer`, a soft preference the buyer honors only
 * among sellers the key's policy allows) and speaks its protocol, so the reply
 * normally needs no conversion between API standards: the seller that answered
 * the chat last, else Auto's first choice in the gateway's route preview.
 */
import type { ChatRoutePreview } from '../../shared/chat-gateway-types.js';

/** The header the buyer reads as a soft seller preference for one request. */
export const PREFER_PEER_HEADER = 'x-antseed-prefer-peer';

export { lastServingSeller } from '../../shared/serving-seller.js';

/** Auto's first choice in the gateway's route preview: the eligible seller ranked first. */
export function previewFirstSeller(preview: ChatRoutePreview): string | null {
  let first: { peerId: string; rank: number } | null = null;
  for (const candidate of preview.candidates) {
    if (!candidate.eligible || candidate.rank === null) continue;
    if (!first || candidate.rank < first.rank) first = { peerId: candidate.peerId, rank: candidate.rank };
  }
  return first?.peerId ?? null;
}
