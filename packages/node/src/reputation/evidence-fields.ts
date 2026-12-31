import type { PeerInfo } from '../types/peer.js';

/** One trust read of the address a seller is paid at, with the score it gives: void once its seller contract changes. */
export const CHAIN_READ_FIELDS = [
  'onChainAgentId', 'onChainChannelCount', 'onChainGhostCount', 'onChainTotalVolumeUsdcMicros', 'onChainLastSettledAtSec', 'onChainStakedAtSec',
  'onChainUsageEpoch', 'onChainUsageShareBps', 'onChainUsageLastEpochUsdcMicros', 'onChainPoolStakeAnts', 'onChainPoolPowerShareBps',
  'onChainWashFlagged', 'onChainWashShareBps', 'onChainWashFetchedAt', 'onChainStatsFetchedAt', 'onChainSybilRisk', 'onChainSybilFlags',
  'onChainReputationScore', 'trust',
] as const satisfies readonly (keyof PeerInfo)[];

/** What the verification contracts say about a seller's agent. */
export const VERDICT_FIELDS = [
  'onChainDiffServices', 'onChainSameServices', 'onChainVerificationStatus', 'onChainVerificationFetchedAt', 'onChainVerificationServices', 'onChainAgentVerdicts',
] as const satisfies readonly (keyof PeerInfo)[];
