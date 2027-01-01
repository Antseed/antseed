import type { PeerInfo } from '../types/peer.js';

/** What a buyer's chain read says about a peer, with the score it gives. A later read replaces all of it. */
export const CHAIN_READ_FIELDS = [
  'onChainAgentId', 'onChainChannelCount', 'onChainGhostCount', 'onChainTotalVolumeUsdcMicros', 'onChainLastSettledAtSec',
  'onChainUsageEpoch', 'onChainUsageShareBps', 'onChainUsageLastEpochUsdcMicros', 'onChainPoolStakeAnts', 'onChainPoolPowerShareBps',
  'onChainWashFlagged', 'onChainWashShareBps', 'onChainWashFetchedAt', 'onChainStatsFetchedAt', 'onChainReadSequence', 'onChainReputationScore', 'trust',
] as const satisfies readonly (keyof PeerInfo)[];

/** When the last chain read behind `peer` started; 0 when it was never read. */
export function chainReadAt(peer: PeerInfo): number {
  return Math.max(peer.onChainStatsFetchedAt ?? 0, peer.onChainWashFetchedAt ?? 0);
}
