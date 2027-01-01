import type { PeerMetadata } from "../discovery/peer-metadata.js";
import type { DomainVerificationResult } from "../discovery/domain-verification.js";
import type { GithubVerificationResult } from "../discovery/github-verification.js";

// PeerId primitives moved to @antseed/protocol.
export { toPeerId, peerIdToAddress, type PeerId } from '@antseed/protocol/peer-id';
import type { PeerId } from '@antseed/protocol/peer-id';

export type { TokenPricingUsdPerMillion } from '@antseed/protocol/peer-metadata';
export type {
  ProviderPricingMatrixEntry,
  ProviderServiceCategoryMatrixEntry,
  ProviderServiceApiProtocolMatrixEntry,
  ProviderServiceUnitBillingModelMatrixEntry,
  ProviderServiceCapabilityMatrixEntry,
  ProviderServiceHealthMatrixEntry,
  ProviderServicePerformanceMatrixEntry,
} from '@antseed/protocol/peer-pricing';
import type {
  ProviderPricingMatrixEntry,
  ProviderServiceCategoryMatrixEntry,
  ProviderServiceApiProtocolMatrixEntry,
  ProviderServiceUnitBillingModelMatrixEntry,
  ProviderServiceCapabilityMatrixEntry,
  ProviderServiceHealthMatrixEntry,
  ProviderServicePerformanceMatrixEntry,
} from '@antseed/protocol/peer-pricing';

import type { TrustBreakdown } from '../reputation/trust-score.js';

export interface PeerVerificationResults {
  /** Buyer-collected public history for verified identities (GitHub portfolio, domain registration). */
  identityHistory?: import('../reputation/identity-history.js').IdentityHistoryEvidence;
  /** True when every announced external claim verified successfully. */
  verified: boolean;
  /** Buyer-local time when the latest verification pass completed. */
  checkedAtMs: number;
  /** Domain ownership verification results, one per announced domain claim. */
  domains: DomainVerificationResult[];
  /** GitHub account ownership verification results, one per announced GitHub claim. */
  github: GithubVerificationResult[];
}

/** Information about a known peer. */
export interface PeerInfo {
  /** Unique peer identifier (EVM address, 40 hex chars). */
  peerId: PeerId;
  /** Human-readable label, optional. */
  displayName?: string;
  /** Last known STUN-resolved public address. */
  publicAddress?: string;
  /** Validated DHT discovery endpoint kept as a guarded fallback when `publicAddress` is a different override. */
  discoveryAddress?: string;
  /** Last seen timestamp (Unix ms). */
  lastSeen: number;
  /**
   * Last timestamp (Unix ms) at which the buyer successfully reached this peer
   * over the transport (e.g. a completed request). Decoupled from `lastSeen`,
   * which reflects DHT announcements, so a peer known to be alive survives
   * transient DHT staleness.
   */
  lastReachedAt?: number;
  /** LLM providers this peer is offering (empty if buyer-only). */
  providers: string[];
  /** Protocol capabilities announced by the peer. */
  capabilities?: string[];
  /** Seller-reported reputation score (0-100). */
  reputationScore?: number;
  /** Provider/service-aware pricing map announced by seller. */
  providerPricing?: Record<string, ProviderPricingMatrixEntry>;
  /** Provider/service category tags announced by seller. */
  providerServiceCategories?: Record<string, ProviderServiceCategoryMatrixEntry>;
  /** Provider/service API protocols announced by seller. */
  providerServiceApiProtocols?: Record<string, ProviderServiceApiProtocolMatrixEntry>;
  /** Provider/service/protocol unit billing models announced by seller. */
  providerServiceUnitBillingModels?: Record<string, ProviderServiceUnitBillingModelMatrixEntry>;
  /** Provider/service model capability hints announced by seller. */
  providerServiceCapabilities?: Record<string, ProviderServiceCapabilityMatrixEntry>;
  /** Provider/service self health check results announced by seller (metadata v13+). */
  providerServiceHealth?: Record<string, ProviderServiceHealthMatrixEntry>;
  /** Provider/service performance the seller measured on its buyer traffic (metadata v14+). */
  providerServicePerformance?: Record<string, ProviderServicePerformanceMatrixEntry>;
  /** Deterministic fallback default input price (USD per 1M tokens). */
  defaultInputUsdPerMillion?: number;
  /** Deterministic fallback default output price (USD per 1M tokens). */
  defaultOutputUsdPerMillion?: number;
  /** Deterministic fallback default cached input price (USD per 1M tokens). */
  defaultCachedInputUsdPerMillion?: number;
  /** Maximum concurrent requests the peer can handle. */
  maxConcurrency?: number;
  /** Current number of requests the peer is handling. */
  currentLoad?: number;
  /** On-chain ERC-8004 agent ID, resolved through the seller registry. */
  onChainAgentId?: number;
  /** Buyer-computed trust score (0-100). See `computeTrustScore`. */
  onChainReputationScore?: number;
  /** Parts that make up `onChainReputationScore`. */
  trust?: TrustBreakdown;
  /** Local sybil-risk heuristic in [0, 1]. Display-only; not part of the trust score. */
  onChainSybilRisk?: number;
  /** Sybil signals that fired for this peer. */
  onChainSybilFlags?: string[];
  /** Lifetime settled channel count from `AntseedChannels`. */
  onChainChannelCount?: number;
  /** Lifetime ghost (timed-out, unsettled) channel count from `AntseedChannels`. */
  onChainGhostCount?: number;
  /** Lifetime settled volume in micro-USDC from `AntseedChannels`. */
  onChainTotalVolumeUsdcMicros?: number;
  /** Unix seconds of the most recent settlement. */
  onChainLastSettledAtSec?: number;
  /** Unix seconds when the seller first staked on the legacy USDC staking contract, when known. */
  onChainStakedAtSec?: number;
  /** Current recognized-usage epoch at the time of the read. */
  onChainUsageEpoch?: number;
  /** Seller pool's share of all pools' recognized-usage points in the previous epoch, in basis points. */
  onChainUsageShareBps?: number;
  /** Recognized usage points (micro-USDC) credited to the seller in the previous epoch. */
  onChainUsageLastEpochUsdcMicros?: number;
  /** ANTS actively staked in the seller's pool this epoch (whole ANTS). */
  onChainPoolStakeAnts?: number;
  /** Seller pool's share of total network staking power this epoch, in basis points. */
  onChainPoolPowerShareBps?: number;
  /** True when `AntseedWashTradingRegistry.isProvenWashTrader` is set for the seller. */
  onChainWashFlagged?: boolean;
  /** Proven wash share of the seller's volume, in basis points. */
  onChainWashShareBps?: number;
  /** Unix ms of the read that confirmed `onChainWashFlagged`, set only when the rest of that read failed. */
  onChainWashFetchedAt?: number;
  /**
   * Advertised services with a live DIFF verdict on `AntseedVerificationResults`, as
   * trimmed lowercase service names. Each one keeps 10% of its effective
   * reputation (see `effectiveModelReputationScore`). Absent when unread.
   */
  onChainDiffServices?: string[];
  /**
   * Advertised services with a live SAME verdict, as trimmed lowercase service
   * names. Display only: reputation does not use them. Absent when unread.
   */
  onChainSameServices?: string[];
  /**
   * The seller agent's on-chain verification status (every service with a live verdict) and
   * the points multiplier the verification policy gives it, in bps (null when the rates are
   * unread). A multiplier below 10,000 cuts the trust score by the same factor.
   */
  onChainVerificationStatus?: { sameCount: number; diffCount: number; pointsMultiplierBps: number | null };
  /**
   * For each advertised service, as such a name, the Unix ms when the last verification read that covered it started,
   * also one that found no verdict. The others are unread, not clean. Absent in older saved state, where one read,
   * that of `onChainVerificationFetchedAt`, covered them all.
   */
  onChainVerificationReads?: Record<string, number>;
  /** Unix ms when the verification read behind `onChainVerificationStatus` started, the last one of the agent. */
  onChainVerificationFetchedAt?: number;
  /**
   * Place of the read behind each time in `onChainVerificationReads` among those this node started. Orders reads of the
   * same run, also when they started in the same millisecond; against a saved read, the time decides. Not saved.
   */
  onChainVerificationReadSequences?: Record<string, number>;
  /** The same for the read behind `onChainVerificationStatus`. Not saved. */
  onChainVerificationSequence?: number;
  /**
   * Unix ms when the last complete chain read of this peer started, also one that confirmed it has no agent id.
   * Orders reads, and throttles repeat chain reads across discovery cycles.
   */
  onChainStatsFetchedAt?: number;
  /** Place of the last chain read behind this peer among those this node started. Orders all reads of the same run; against a saved read, the time decides. Not saved. */
  onChainReadSequence?: number;
  /** Full peer metadata, if available (set after metadata resolution). */
  metadata?: PeerMetadata;
  /** Buyer-computed results for external ownership claims announced in metadata. */
  verificationResults?: PeerVerificationResults;
}
