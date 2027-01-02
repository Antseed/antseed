import type { PeerInfo } from '../types/peer.js';

/** The wash verdict. It is about the payment address, so it also stays when the agent changes. */
export const WASH_READ_FIELDS = ['onChainWashFlagged', 'onChainWashShareBps', 'onChainWashFetchedAt'] as const satisfies readonly (keyof PeerInfo)[];

/** What a buyer's chain read says about a peer, with the score it gives. A later read replaces all of it. */
export const CHAIN_READ_FIELDS = [
  'onChainAgentId', 'onChainChannelCount', 'onChainGhostCount', 'onChainTotalVolumeUsdcMicros', 'onChainLastSettledAtSec',
  'onChainUsageEpoch', 'onChainUsageShareBps', 'onChainUsageLastEpochUsdcMicros', 'onChainPoolStakeAnts', 'onChainPoolPowerShareBps',
  ...WASH_READ_FIELDS, 'onChainStatsFetchedAt', 'onChainAgentFetchedAt', 'onChainReadSequence',
  'onChainReputationScore', 'trust',
] as const satisfies readonly (keyof PeerInfo)[];

/** The verification verdicts of the agent `onChainAgentId`. They count for no other agent. */
export const VERIFICATION_READ_FIELDS = [
  'onChainDiffServices', 'onChainSameServices', 'onChainVerificationStatus', 'onChainVerificationFetchedAt',
] as const satisfies readonly (keyof PeerInfo)[];

/** The display-only sybil heuristic about the agent. Kept apart: a read of a single seller does not compute it again. */
const SYBIL_FIELDS = ['onChainSybilRisk', 'onChainSybilFlags'] as const satisfies readonly (keyof PeerInfo)[];

/** Everything about the agent `onChainAgentId` that its chain read does not replace by itself. */
export const AGENT_FIELDS = [...VERIFICATION_READ_FIELDS, ...SYBIL_FIELDS] as const satisfies readonly (keyof PeerInfo)[];

/** The seller contract the peer announces to be paid at, normalized; null when it is paid at its own wallet. */
export function sellerContractOf(p: PeerInfo): string | null {
  return p.metadata?.sellerContract?.toLowerCase().replace(/^0x/, '') ?? null;
}

/** When the last chain read behind `peer` started; 0 when it was never read. */
export function chainReadAt(peer: PeerInfo): number {
  return Math.max(peer.onChainStatsFetchedAt ?? 0, peer.onChainWashFetchedAt ?? 0, peer.onChainAgentFetchedAt ?? 0);
}

/** Whether the chain said enough about `peer` to score it. Until then, its identity alone would score it too low. */
export function hasChainScore(peer: PeerInfo): boolean {
  return peer.onChainStatsFetchedAt !== undefined || peer.onChainWashFlagged === true;
}
