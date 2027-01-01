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

/** An endpoint of a peer, with the seller contract paid there (lowercase, no `0x`; null when it names none). */
export interface PeerContact {
  publicAddress?: string;
  sellerContract: string | null;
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
  /** The last time the buyer reached this peer at its current `publicAddress` and seller contract. */
  endpointReachedAt?: number;
  /** The last time the buyer reached this peer anywhere else: it counts again if the peer goes back there. */
  otherContact?: PeerContact & { reachedAt: number };
  /**
   * When the buyer last had to discard `lastSeen` or `lastReachedAt`, because the clock was set back. Only keeps the
   * peer in the cache: it was neither seen nor reached then.
   */
  retainedAt?: number;
  /**
   * When the announcements that the buyer no longer goes by were signed, as long as discovery would still accept them. Once
   * the clock was set back, their time alone does not tell them from a new one.
   */
  pastAnnouncements?: number[];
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
  /**
   * Unix ms of the read that confirmed `onChainWashFlagged`, set only when the rest of that read failed: the other
   * signals are then of the read at `onChainStatsFetchedAt`, or were never read.
   */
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
   * the points multiplier the verification policy gives it, in bps (null when no policy is
   * configured or its rates are unread). A multiplier below 10,000 cuts the trust score by the same factor.
   */
  onChainVerificationStatus?: { sameCount: number; diffCount: number; pointsMultiplierBps: number | null };
  /** Unix ms of the verification read behind `onChainDiffServices` and `onChainSameServices`. */
  onChainVerificationFetchedAt?: number;
  /**
   * The services (verification keys) that read covered, set only when it did not cover all the peer
   * lists: the read says nothing about the others. The buyer proxy merges by it and does not keep it.
   */
  onChainVerificationServices?: string[];
  /**
   * What is known of the verdicts of each agent id (0: none): every service with the time of its own last
   * check, and the agent's status from the read at `fetchedAt`. The buyer proxy keeps it for every seller
   * it has merged, with the DIFF penalties of agent ids the seller used before; the node sets it when
   * reads of different times answer for a peer. The verification fields above are what these give together.
   */
  onChainAgentVerdicts?: Array<{
    agentId: number;
    fetchedAt: number;
    services: Array<{ service: string; fetchedAt: number; verdict?: 'diff' | 'same' }>;
    status?: PeerInfo['onChainVerificationStatus'];
    /** Set when the multiplier in `status` is of an earlier read, because the one at `fetchedAt` could not read the policy's rates. */
    multiplierFetchedAt?: number;
  }>;
  /**
   * Unix ms when the chain read behind this peer's on-chain stats started, also when it confirmed that
   * the peer has no agent id. Orders reads, and throttles repeats across discovery cycles.
   */
  onChainStatsFetchedAt?: number;
  /** Full peer metadata, if available (set after metadata resolution). */
  metadata?: PeerMetadata;
  /** Buyer-computed results for external ownership claims announced in metadata. */
  verificationResults?: PeerVerificationResults;
}
