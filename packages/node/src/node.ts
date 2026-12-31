import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";
import { IDENTITY_HISTORY_TTL_MS, IdentityHistoryCollector } from './reputation/identity-history.js';
import { computeTrustScore } from './reputation/trust-score.js';
import { TrustSignalsClient, type TrustSignals, type TrustSignalsRead } from './payments/evm/trust-signals-client.js';
import { VerificationSignalsClient, type ServiceVerdicts } from './payments/evm/verification-signals-client.js';
import { MAX_CLOCK_AHEAD_MS, VERIFICATION_STATUS_STALE_MAX_MS, isRecentRead } from './reputation/model-reputation.js';
import { advertisedVerificationKeys, countingStatus, liveVerdicts, mergeVerdictReads, verdictRead, type AgentVerdicts } from './reputation/agent-verdicts.js';
import { CHAIN_READ_FIELDS, VERDICT_FIELDS } from './reputation/evidence-fields.js';
import { getPeerReadOrder, getVerdictOrder, nextReadSeq, serviceSeqOf, setPeerReadOrder, setVerdictOrder } from './reputation/read-order.js';

import type { Identity, IdentityStore } from "./p2p/identity.js";
import { loadOrCreateIdentity } from "./p2p/identity.js";
import type { PeerId } from "./types/peer.js";
import type { PeerInfo, PeerVerificationResults } from "./types/peer.js";
import { peerIdToAddress } from "./types/peer.js";
import { isPricedProviderService } from "./billing/priced-service.js";
import type {
  SerializedHttpRequest,
  SerializedHttpResponse,
} from "./types/http.js";
import { MeteringStorage } from "./metering/storage.js";
import { MeteringRetention } from "./metering/retention.js";
import { ResourceOwnershipStore } from "./resources/resource-ownership-store.js";
import { ReceiptGenerator } from "./metering/receipt-generator.js";
import {
  SellerSessionTracker,
  type SellerSessionSnapshot,
} from "./metering/seller-session-tracker.js";
import { ConnectionState } from "./types/connection.js";
import {
  DHTNode,
  DEFAULT_DHT_CONFIG,
  SUBNET_COUNT,
  type DHTNodeConfig,
} from "./discovery/dht-node.js";
import { toBootstrapConfig, OFFICIAL_BOOTSTRAP_NODES, PUBLIC_FALLBACK_BOOTSTRAP_NODES, mergeBootstrapNodes } from "./discovery/bootstrap.js";
import {
  ConnectionManager,
  PeerConnection,
} from "./p2p/connection-manager.js";
import {
  PeerAnnouncer,
  builtinPeerCapabilities,
  type AnnouncerConfig,
  type SellerContractConfig,
} from "./discovery/announcer.js";
import type { PeerVerifications, ServiceHealth } from "./discovery/peer-metadata.js";
import { mergeProviderAnnouncements, serviceHealthOf } from "./discovery/peer-metadata.js";
import { verifyPeerMetadataDomains } from "./discovery/domain-verification.js";
import { verifyPeerMetadataGithub } from "./discovery/github-verification.js";
import { normalizePeerId } from "./discovery/verification-utils.js";
import { FlaggedPeers } from "./flagged-peers.js";
import {
  PeerLookup,
  DEFAULT_LOOKUP_CONFIG,
  preferFreshestResultPerPeer,
  type LookupConfig,
  type LookupResult,
} from "./discovery/peer-lookup.js";
import { HttpMetadataResolver } from "./discovery/http-metadata-resolver.js";
import { ProxyMux } from "./proxy/proxy-mux.js";
import { PaymentMux } from "./p2p/payment-mux.js";
import { SweepMux } from "./p2p/sweep-mux.js";
import { VerificationMux } from "./verification/verification-mux.js";
import { DepositRelayer } from "./payments/deposit-relayer.js";
import {
  CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1,
  CONNECTION_CAPABILITY_RELAYS_TRANSFERS_V1,
  CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
  CONNECTION_CAPABILITY_WEBRTC_V1,
  peerSupportsCooperativeClose,
  type SweepRequestPayload,
  type TransferRequestPayload,
  type SweepReceiptPayload,
  type CloseChannelResultPayload,
} from "./types/protocol.js";
import { VerificationStorage } from "./verification/storage.js";
import { VerificationSampler } from "./verification/samples.js";
import { VerificationRetention } from "./verification/retention.js";
import type { ResponseAuthSink } from "@antseed/buyer-core";
import { FrameDecoder, encodeFrame } from "./p2p/message-protocol.js";
import { KeepaliveManager, buildPongPayload } from "./p2p/keepalive.js";
import { DEFAULT_INBOUND_IDLE_TIMEOUT_MS, FREE_SESSION_IDLE_TIMEOUT_MS, InboundIdleTracker } from "./p2p/inbound-idle-tracker.js";
import { MessageType } from "./types/protocol.js";
import type {
  Provider,
  ProviderStreamCallbacks,
} from "./interfaces/seller-provider.js";
import type { Router } from "./interfaces/buyer-router.js";
import type { Prover } from "./interfaces/plugin.js";
import { NatTraversal } from "./p2p/nat-traversal.js";
import { getOrOpenOutboundConnection } from "./p2p/outbound-connection.js";
import {
  bindPeerMux,
  muxMatchesConnection,
  muxOwnedByClosingConnection,
  paymentMuxOwnedByConnection,
  retryOnConnectionNotOpen,
} from "./p2p/mux-binding.js";
import { signUtf8 } from "./p2p/identity.js";
import {
  BalanceManager,
  type PaymentConfig,
  type PaymentMethod,
  DepositsClient,
  ChannelsClient,
  FreeUsageClient,
  BuyerFreeUsageManager,
  SellerFreeUsageManager,
  SellerFreeTierLimiter,
  type SellerFreeTierConfig,
  SellerBuyerLimiter,
  type SellerBuyerLimitsConfig,
  StakingClient,
  ChannelStore,
  CHANNEL_KIND,
  CHANNEL_ROLE,
  CHANNEL_STATUS,
  type StoredChannel,
} from "./payments/index.js";
import { debugLog, debugWarn } from "./utils/debug.js";
import { NodeWorkerE2EClient, type NodeWorkerE2EClientOptions } from "./colony-pool/client.js";
import { WORKER_E2E_CAPABILITY, workerE2EProviderCapability } from "./colony-pool/worker-crypto.js";
import { ColonyPoolClient } from "./payments/evm/colony-pool-client.js";
import { endedColonyPool, settleEndedChannelHeld } from "./colony-pool/held-release.js";
import { formatRpcErrorForLog } from "./payments/rpc-error-log.js";
import { formatPublicAddress, parsePublicAddress } from "./discovery/public-address.js";
import { isBlockedHost, isPrivateDiscoveryNetwork } from "./discovery/address-guard.js";
import { MAX_PEER_CAPABILITIES } from "./discovery/metadata-validator.js";
import { sanitizePeerDisplayName } from "./discovery/display-name.js";
import { BuyerPaymentManager, type BuyerPaymentConfig } from "./payments/buyer-payment-manager.js";
import { BuyerPaymentNegotiator } from "./payments/buyer-payment-negotiator.js";
import { RpcHealthMonitor, type RpcHealthStatus } from "./payments/rpc-health.js";
import { SellerAddressResolver } from "./discovery/seller-address-resolver.js";
import { SellerPoolsClient } from "./payments/evm/seller-pools-client.js";
import { FreeTierStakeResolver } from "./payments/free-tier-stake-resolver.js";
import { encodeFreeTierDelegationsHeader, type FreeTierDelegation } from "./payments/free-tier-delegation.js";
import { Contract as EthersContract, type AbstractProvider } from "ethers";
import { SellerPaymentManager, type EndedChannelAuth, type SellerPaymentConfig } from "./payments/seller-payment-manager.js";
import { IdentityClient } from "./payments/evm/identity-client.js";
import { SellerRequestHandler, assertSameNameUpstreamsAgree, assertSingleRoutingService } from "./seller-request-handler.js";
import { ServicePerformanceTracker } from "./health/service-performance.js";
import { announcedProviderName, withDefaultServiceApiProtocols } from "./discovery/provider-id.js";
import {
  BuyerRequestHandler,
  type RequestStreamCallbacks,
  type RequestStreamResponseMetadata,
  type RequestExecutionOptions,
} from "./buyer-request-handler.js";
import {
  buildSybilContext,
  computeOnChainSybilRisk,
  type SybilContext,
} from "./reputation/sybil-risk.js";
import { buyerFault } from "./errors.js";
import {
  BuyerIdentityContext,
  DEFAULT_BUYER_IDENTITY,
  isValidBuyerIdentityName,
} from "./buyer-identity-context.js";

/** Store the trust score on the peer; leaves the fields untouched when the peer is unscored. */
function applyTrust(peer: PeerInfo): void {
  const trust = computeTrustScore(peer);
  if (!trust) return;
  peer.trust = trust;
  peer.onChainReputationScore = trust.score;
}

/** How long an on-chain trust read of a peer is reused before it is read again. */
export const ON_CHAIN_STATS_TTL_MS = 120_000;
/**
 * How long "no agent id" is remembered: short, so a seller that registers
 * shows up with its trust score within a couple of minutes.
 */
export const ON_CHAIN_STATS_MISS_TTL_MS = 2 * 60_000;
const ON_CHAIN_STATS_CACHE_MAX_ENTRIES = 4096;
/** How long a verification read of a seller's services is reused before it is read again. */
export const VERIFICATION_STATUS_TTL_MS = 120_000;
/**
 * How long the last good verification read stands in for failed refreshes.
 * Past this, the buyer fails open: no DIFF penalty until a read succeeds.
 * `hasLiveDiffVerdict` applies the same bound to carried or saved copies.
 */
export { VERIFICATION_STATUS_STALE_MAX_MS };

function sellerContractOf(p: PeerInfo): string | null {
  return p.metadata?.sellerContract?.toLowerCase().replace(/^0x/, '') ?? null;
}

/** Set to `undefined`, not deleted, so a caller that merges this peer over an older copy drops them too. */
function clearFields(p: PeerInfo, fields: readonly (keyof PeerInfo)[]): void {
  Object.assign(p, Object.fromEntries(fields.map((field) => [field, undefined])));
}

/** Drop a peer's verification verdicts. */
function clearVerificationSignals(p: PeerInfo): void {
  clearFields(p, VERDICT_FIELDS);
  setPeerReadOrder(p, { verdict: undefined });
}

/**
 * Drop everything the chain said about a peer that has no agent id now.
 * DIFF verdicts and their read time stay: a live DIFF penalty runs until it expires. The buyer
 * proxy keeps a live seller-wide penalty the same way, since only it may still know the old status.
 */
function clearAgentSignals(p: PeerInfo): void {
  clearFields(p, CHAIN_READ_FIELDS);
  if (p.onChainDiffServices?.length) clearFields(p, ['onChainVerificationStatus', 'onChainSameServices', 'onChainAgentVerdicts']);
  else clearVerificationSignals(p);
}

/** Copy one batched trust read onto a peer. */
function applyTrustSignals(p: PeerInfo, read: TrustSignals, fetchedAt: number, seq: number): void {
  if (read.agentId > 0) {
    // The verdicts on the peer were read for its old agent id: they say nothing about the new one.
    if (p.onChainAgentId !== undefined && p.onChainAgentId !== read.agentId) clearVerificationSignals(p);
    p.onChainAgentId = read.agentId;
  } else {
    // A proven wash trader that gave up its agent id: only its wash verdict is left.
    clearAgentSignals(p);
  }
  if (read.channelCount !== undefined) p.onChainChannelCount = read.channelCount;
  if (read.ghostCount !== undefined) p.onChainGhostCount = read.ghostCount;
  if (read.totalVolumeUsdcMicros !== undefined) p.onChainTotalVolumeUsdcMicros = read.totalVolumeUsdcMicros;
  if (read.lastSettledAtSec !== undefined) p.onChainLastSettledAtSec = read.lastSettledAtSec;
  if (read.usageEpoch !== undefined) {
    p.onChainUsageEpoch = read.usageEpoch;
    p.onChainUsageShareBps = read.usageShareBps;
    p.onChainUsageLastEpochUsdcMicros = read.usageLastEpochUsdcMicros;
  }
  if (read.poolStakeAnts !== undefined) p.onChainPoolStakeAnts = read.poolStakeAnts;
  if (read.poolPowerShareBps !== undefined) p.onChainPoolPowerShareBps = read.poolPowerShareBps;
  if (read.washFlagged !== undefined) p.onChainWashFlagged = read.washFlagged;
  if (read.washShareBps !== undefined) p.onChainWashShareBps = read.washShareBps;
  delete p.onChainWashFetchedAt;
  p.onChainStatsFetchedAt = fetchedAt;
  setPeerReadOrder(p, { chainStats: seq, wash: undefined });
}

/** Copy what is known of a peer's agent onto the peer, for the `services` the peer advertises, and note when it does not cover them all. */
function applyVerdicts(peer: PeerInfo, services: readonly string[], known: AgentVerdicts): void {
  const listed = new Set(services);
  const checks = known.services.filter((check) => listed.has(check.service));
  peer.onChainDiffServices = checks.filter((check) => check.verdict === 'diff').map((check) => check.service);
  peer.onChainSameServices = checks.filter((check) => check.verdict === 'same').map((check) => check.service);
  if (checks.length < listed.size) peer.onChainVerificationServices = checks.map((check) => check.service).sort();
  else delete peer.onChainVerificationServices;
  const order = getVerdictOrder(known);
  setPeerReadOrder(peer, { verdict: order });
  // One time is not enough for checks of different reads.
  if (known.multiplierFetchedAt !== undefined || checks.some((check) => check.fetchedAt !== known.fetchedAt || serviceSeqOf(order, check.service) !== order?.seq)) {
    peer.onChainAgentVerdicts = [setVerdictOrder({ ...known, services: checks }, order)];
  } else delete peer.onChainAgentVerdicts;
  const status = countingStatus(known);
  if (status) peer.onChainVerificationStatus = { ...status };
  else delete peer.onChainVerificationStatus;
  peer.onChainVerificationFetchedAt = known.fetchedAt;
  // The trust score carries the verification multiplier: recompute it from its parts.
  applyTrust(peer);
}

/** The chain confirmed at `fetchedAt` that the peer has no agent id: score it without chain signals. */
function applyNoAgentId(p: PeerInfo, fetchedAt: number, seq: number): void {
  clearAgentSignals(p);
  // A reader orders this answer against other reads, like any other.
  p.onChainStatsFetchedAt = fetchedAt;
  setPeerReadOrder(p, { chainStats: seq, wash: undefined });
  applyTrust(p);
}

/** A proven wash trader confirmed by a read whose other calls failed. */
type WashRead = { washShareBps?: number; fetchedAt: number; seq: number };

/**
 * What the trust reads of the address a peer is paid at said. `signals` are of the last complete one, at `fetchedAt`
 * (null = no agent id), or undefined with time and order 0 when there was none. `wash` was confirmed after it.
 */
type ChainRead = { signals: TrustSignals | null | undefined; fetchedAt: number; seq: number; sellerContract: string | null; wash?: WashRead };

/** When the last read that said something ended up in `read`. */
function lastReadAt(read: ChainRead): number {
  return read.wash?.fetchedAt ?? read.fetchedAt;
}

/** The order of that read. */
function lastReadSeq(read: ChainRead): number {
  return read.wash?.seq ?? read.seq;
}

/** Mark a proven wash trader. The time of the complete read stays, so that the other signals are read again. */
function applyWashRead(p: PeerInfo, wash: WashRead): void {
  p.onChainWashFlagged = true;
  if (wash.washShareBps === undefined) delete p.onChainWashShareBps;
  else p.onChainWashShareBps = wash.washShareBps;
  p.onChainWashFetchedAt = wash.fetchedAt;
  setPeerReadOrder(p, { wash: wash.seq });
}

/** Copy a chain read onto a peer; true when it has signals to score the peer on. */
function applyChainRead(p: PeerInfo, read: ChainRead): boolean {
  if (read.signals) applyTrustSignals(p, read.signals, read.fetchedAt, read.seq);
  else if (read.signals === null) applyNoAgentId(p, read.fetchedAt, read.seq);
  if (read.wash) applyWashRead(p, read.wash);
  return Boolean(read.signals || read.wash);
}

export type { Provider, ProviderStreamCallbacks };
export type { Router };
export type { BuyerPaymentConfig };
export type { SellerSessionSnapshot };
export type { RequestStreamCallbacks, RequestStreamResponseMetadata, RequestExecutionOptions };

export type BuyerChannelSummary = {
  channelId: string;
  peerId: string;
  seller: string;
  buyer: string;
  /** Live session reserve or persisted confirmed one-off reserve. Null when unavailable. */
  reserveCeiling: string | null;
  /** Latest cumulative SpendingAuth amount persisted in the channel store. */
  cumulativeSigned: string;
  /** Final locally observed settlement amount, when the channel is finished. */
  settledAmount: string | null;
  deadline: number;
  reservedAt: number;
  /** Last local cumulative usage/auth update for this channel. */
  updatedAt: number;
  status: string;
  /** `paid` session channel or `one_off` request channel. */
  channelKind: string;
  /**
   * True only for the session the buyer is currently using with this seller:
   * the one a cooperative close reaches. Older rows still marked active (a
   * session the buyer moved on from) are not live.
   */
  live: boolean;
  requestCount: number;
  tokensDelivered: string;
  outputTokens: string;
};

export interface NodePaymentsConfig {
  /** Enable seller-side payment channels and automatic settlement. */
  enabled?: boolean;
  /** Payment method used for settlement. Default: "crypto" */
  paymentMethod?: PaymentMethod;
  /** @deprecated Ignored. The protocol fee is set on-chain (`PLATFORM_FEE_BPS` on AntseedChannels). */
  platformFeeRate?: number;
  /** Idle time before calling settle() to collect earnings (channel stays open). Default: 10 min. */
  settlementIdleMs?: number;
  /** Idle time before calling close() to end the channel entirely. Default: 12 hours. */
  closeIdleMs?: number;
  /** Default deposit amount in USDC units. Default: "1" */
  defaultDepositAmountUSDC?: string;
  /** Optional seller wallet address for auto-funded deposit. */
  sellerWalletAddress?: string;
  /** Settlement backend configuration (crypto). */
  paymentConfig?: PaymentConfig | null;
  /** Base JSON-RPC URL (e.g. http://127.0.0.1:8545 for anvil) */
  rpcUrl?: string;
  /** Additional RPC endpoints for transparent failover via ethers FallbackProvider (quorum=1). */
  fallbackRpcUrls?: string[];
  /**
   * A provider the host shares for read-only chain calls (discovery's on-chain
   * peer enrichment): e.g. one that batches into Multicall3 and backs off on
   * 429s. Transactions always use the payment clients' own providers.
   */
  readProvider?: AbstractProvider;
  /** Deployed AntseedDeposits contract address */
  depositsAddress?: string;
  /** Deployed AntseedChannels contract address */
  channelsAddress?: string;
  /** Optional deployed AntseedFreeUsage contract address */
  freeUsageAddress?: string;
  /** USDC token contract address */
  usdcAddress?: string;
  /** ERC-8004 IdentityRegistry contract address */
  identityRegistryAddress?: string;
  /** AntseedSellerRegistry (or legacy AntseedStaking) contract address: seller → agent id. */
  stakingAddress?: string;
  /** AntseedSellerPools contract address (buyer trust score: pool staking power). */
  sellerPoolsAddress?: string;
  /** AntseedUsageAccounting contract address (buyer trust score: recognized usage per epoch). */
  usageAccountingAddress?: string;
  /** AntseedWashTradingRegistry contract address (buyer trust score: proven wash traders). */
  washTradingRegistryAddress?: string;
  /** AntseedKbfAudits contract address (buyer reputation: services with a live DIFF verdict keep 10%). */
  verificationContractAddress?: string;
  /** AntseedVerificationResults address; discovered from the KBF contract when absent. */
  verificationResultsAddress?: string;
  /** AntseedVerificationPointsPolicy address (buyer trust: a seller's points multiplier below 100% cuts its trust). */
  verificationPointsPolicyAddress?: string;
  /** Chain ID for EIP-712 domain. Default: 8453 (Base) */
  chainId?: number;
  /** Default maximum USDC per spending auth. Default: 500000 ($0.50) */
  defaultMaxAmountUsdc?: string;
  /** Default auth duration in seconds. Default: 90000 */
  defaultAuthDurationSecs?: number;
  /** Minimum USDC per request (base units) for seller. Default: "10000" ($0.01). */
  minBudgetPerRequest?: string;
  /** First reserve the seller suggests to a new buyer (base units). Default: "1000000" ($1.00). */
  suggestedReserveAmount?: string;
  /** Minimum unsettled delta (base units) required before idle settle submits a tx. Default: "2000" (~$0.002). */
  minSettleDelta?: string;
  /** Serve channels whose buyer already requested close on-chain, risking uncollectible work. Default: false. */
  serveWhileClosePending?: boolean;
  /** Optional seller-side slack for estimate-only reserve preflight checks. Unset disables estimate-only rejection. */
  reserveEstimateOverdraftUsdc?: string;
  /** Maximum USDC the buyer authorizes per single request (base units). Default: "500000" ($0.50). */
  maxPerRequestUsdc?: string;
  /** Maximum total USDC the buyer will reserve in a single SpendingAuth (base units). Default: "10000000" ($10.00). */
  maxReserveAmountUsdc?: string;
  /** Maximum USDC the buyer pays for one video generation (base units). Default: "5000000" ($5.00). */
  maxVideoRequestUsdc?: string;
  /** Disable per-service buyer attribution in metadata v2. Default: false. */
  disableMetadataV2Services?: boolean;
  /** Deployed AntseedDepositRelay contract address (gasless deposit sweeps). */
  depositRelayAddress?: string;
  /** Chainlink ETH/USD aggregator the sweep relayer prices gas with (chain-config `ethUsdPriceFeedAddress`). */
  ethUsdPriceFeedAddress?: string;
}

export interface NodeRelayerConfig {
  /** Relay buyer deposit sweeps with the seller wallet. Default: true (opt-out). */
  enabled?: boolean;
  /** Minimum acceptable profit (FEE - estimated gas cost) in USDC base units.
   *  May be negative to relay at a loss (local testing). Default: "0". */
  minProfitBaseUnits?: string;
  /** Max concurrent sweep submissions. Default: 2. */
  maxInFlight?: number;
  /** Max sweep requests accepted per peer per minute. Default: 6. */
  maxPerPeerPerMinute?: number;
}

export interface NodeVerificationConfig {
  /** Random sample rate for storing full buyer request/response evidence. Default: 0.005. */
  sampleRate?: number;
  /** Maximum combined encoded request + response bytes per sample. Default: 16 MiB. */
  maxSampleBytes?: number;
  /** Optional directory for verification samples. Default: <dataDir>/verification_samples. */
  samplesDir?: string;
  /**
   * ResponseAuth records in verification.db older than this are deleted, in
   * the background shortly after start and then hourly. 0 keeps every record.
   * Default: 24 hours.
   */
  responseAuthRetentionMs?: number;
  /** Evidence samples older than this are deleted. 0 keeps samples of any age. Default: 7 days. */
  sampleRetentionMs?: number;
  /** Above this many bytes of samples in total, the oldest are deleted. 0 = no limit. Default: 1 GiB. */
  maxTotalSampleBytes?: number;
  /** Above this many samples, the oldest are deleted. 0 = no limit. Default: 10,000. */
  maxSampleCount?: number;
}

export interface NodeConfig {
  role: 'seller' | 'buyer';
  displayName?: string;
  /** Seller address ("host:port") announced in metadata; its port is announced alongside the listening port in the DHT. */
  publicAddress?: string;
  /** External ownership claims announced in signed peer metadata. */
  verifications?: PeerVerifications;
  /** Extra peer capability strings to advertise (e.g. supported verifier SDKs). */
  capabilities?: string[];
  /** Refuse plaintext TCP and unsigned SDP in both directions. Default false (legacy peers fall back to plaintext). */
  requireSecureTransport?: boolean;
  /** Seller only: inbound sockets whose remote address this returns false for are closed on accept. */
  acceptInboundAddress?: (remoteAddress: string) => boolean;
  /** Seller only: inbound buyer connections held at once; past it new buyers are refused. Metadata requests never count. Default 2048. */
  maxInboundConnections?: number;
  /** Seller only: inbound sockets from one IP at once (raise it behind a TLS gateway or forwarder). Default 64. */
  maxInboundConnectionsPerIp?: number;
  /** Seller only: `GET /metadata` requests answered per IP per minute (raise it behind a TLS gateway or forwarder; 0 = no limit). Default 60. */
  metadataRequestsPerIpPerMinute?: number;
  /**
   * Seller only: announce each provider by an ID (see announcedProviderId)
   * instead of its plugin name, so buyers do not learn the plugin. Off by
   * default while buyers that predate it are in use: they refuse a pinned
   * request naming a provider the peer does not announce.
   */
  announceProviderIds?: boolean;
  /**
   * Seller only: close a buyer's connection after this long with no traffic,
   * unless the buyer has a paid channel open. A buyer with only a free usage
   * session open is kept for 2 hours when that is longer. 0 keeps idle
   * connections. Default 30 minutes.
   */
  inboundIdleTimeoutMs?: number;
  dataDir?: string;           // Default: ~/.antseed
  dhtPort?: number;           // Default: 6881 for seller, 0 for buyer
  signalingPort?: number;     // Default: 6882 for seller
  /** Local address the DHT (UDP) and seller signaling (TCP) sockets bind to. Default: all interfaces. */
  bindHost?: string;
  /** Map seller ports via UPnP/NAT-PMP on start. Default: true. Disable for isolated local testing. */
  natTraversal?: boolean;
  bootstrapNodes?: Array<{ host: string; port: number }>;
  requestTimeoutMs?: number;  // Default: 300000
  /** Timeout in ms for each HTTP metadata fetch during peer discovery. Default: 1500 */
  metadataFetchTimeoutMs?: number;
  /** Maximum buffered body size (bytes) while reconstructing streaming responses. Default: 16 MiB. */
  maxStreamBufferBytes?: number;
  /** Maximum size (bytes) accepted by a buyer for a streamed video download. Default: 512 MiB, clamped to [1, VIDEO_DOWNLOAD_HARD_MAX_BYTES]. */
  maxVideoDownloadBytes?: number;
  /** Maximum upload body size (bytes) a seller will accept per request. Default: 64 MiB. */
  maxUploadBodyBytes?: number;
  /**
   * Seller only: buyer peer IDs (40 hex chars, with or without 0x) whose requests are refused with
   * 403 `buyer_blocked`. Change it at runtime with `setBlockedBuyers`.
   */
  blockedBuyers?: string[];
  /**
   * Most request body bytes a seller holds at once across all buyers, uploads still
   * arriving included; past it a request gets a retryable 503. Never below
   * `maxUploadBodyBytes`. Default: 256 MiB.
   */
  maxInFlightRequestBytes?: number;
  /** Maximum wall time allowed for a streaming response. Default: 30 minutes. */
  maxStreamDurationMs?: number;
  /**
   * Only send colony pools requests for workers whose operator-bound Mac Apple
   * attests, from the pool operator's MDM (docs/protocol/colony-pool.md). Apple
   * attests the Mac the operator bound to the worker, not that the worker's
   * keys, or its decryption of requests, are on it.
   * A worker's own hardening report is self-signed, so it is shown but never
   * enforced.
   */
  requireAppleVerifiedBoundMacs?: boolean;
  /**
   * How many of a colony pool's top-ranked workers each request is encrypted
   * for (1 to 3, default 1). With 1, each request is readable by a single
   * worker and is never sent to another: the buyer holds up to 3 assigned
   * workers and rotates between them (with `colonyPoolReassign`, a request
   * whose worker is busy while another is free is handed back unsent and
   * encrypted for the next). With 2 or 3, the pool can fail over
   * between them without a round trip, and a request none of them could take
   * is encrypted again for new workers once: any of them could read it.
   */
  colonyPoolRecipients?: number;
  /**
   * With one recipient, let a colony pool hand a request back unsent when its
   * worker is busy and another is free, and encrypt it for that one (default
   * off: only the pool's word says no worker read it, so the request waits for
   * its own worker).
   */
  colonyPoolReassign?: boolean;
  /**
   * Only encrypt colony pool requests to these worker addresses. The pool
   * operator chooses the workers and may run some itself; unset, any worker
   * certified for the seller is used.
   */
  colonyPoolAllowedWorkers?: string[];
  /**
   * Only encrypt colony pool requests to workers whose own attestation names
   * one of these Apple Developer team IDs. The team ID is self-reported, not
   * proof of who signed the worker's build: a modified worker can report any
   * team. Use `colonyPoolAllowedWorkers` to restrict who reads a request.
   */
  colonyPoolAllowedTeamIds?: string[];
  /** Allow private/loopback IPs in DHT lookups. Default: false. Set true for local testing. */
  allowPrivateIPs?: boolean;
  /** Allow dialing and fetching metadata from private/loopback/link-local addresses. Default: false. */
  allowPrivateAddresses?: boolean;
  /** Use only the provided bootstrapNodes and skip the official public DHT nodes. Default: false.
   *  Set true for isolated local testing where official nodes must not be contacted. */
  noOfficialBootstrap?: boolean;
  /** Override the DHT operation timeout in ms. Defaults to DEFAULT_DHT_CONFIG.operationTimeoutMs. */
  dhtOperationTimeoutMs?: number;
  /** Optional seller-side payment runtime wiring. */
  payments?: NodePaymentsConfig;
  /**
   * Buyer only: run the channel reconcile pass on its own (at start, when the
   * chain RPC recovers, when a buyer identity is added, and every 5 minutes).
   * Default true. Turn it off for a short-lived node that only looks peers up:
   * it shares the data dir, and so the channel store, of the buyer that owns it.
   */
  autoReconcileBuyerChannels?: boolean;
  /** Optional per-address request limit for zero-priced seller services. */
  freeTier?: SellerFreeTierConfig;
  /**
   * Seller only: keep metering records (requests, receipts, sessions, each
   * naming a buyer) this many days. Finished sessions older than that are
   * deleted whole, in the background shortly after start and once a day. Kept whatever
   * their age: a session it is serving, those of a buyer whose payment channel
   * is not known to have ended, and those from before the local payment
   * channel store. Needs that store (opened for this even when payments are
   * off). A `metering:retention-warning` event tells when old records were left
   * behind, and why. An integer of at least 1, or the constructor throws.
   * Unset keeps everything.
   */
  meteringRetentionDays?: number;
  /** Optional per-buyer token limits per provider, tighter for buyers new to this seller. */
  buyerLimits?: SellerBuyerLimitsConfig;
  /**
   * Buyer side: stakers' signed consent to count their stake toward this
   * node's buyer identities on sellers' staked free tiers. Each identity sends
   * only the delegations naming its own address.
   */
  freeTierDelegations?: FreeTierDelegation[];
  /** Seller free-usage on-chain record batching. */
  freeUsage?: { recordBatchSize?: number; recordFlushIntervalMs?: number };
  /** Seller-side deposit-sweep relayer settings (opt-out, ON by default). */
  relayer?: NodeRelayerConfig;
  /** Optional buyer-side verification storage and sampling settings. */
  verification?: NodeVerificationConfig;
  /** Pluggable identity storage backend. When set, takes precedence over dataDir for identity loading. */
  identityStore?: IdentityStore;
  /**
   * An identity to use as is, ahead of the environment's and the stored one
   * (e.g. a throwaway key for a short-lived discovery node).
   */
  identity?: Identity;
  /** Optional explicit config.json path for runtime config reloads. */
  configPath?: string;
  /**
   * Optional on-chain seller contract (e.g. DiemStakingProxy). When set, the
   * announcer publishes it in metadata; buyers verify the binding by calling
   * `sellerContract.isOperator(peerAddress)`.
   */
  sellerContract?: SellerContractConfig;
}

export interface BuyerUsageChannelPoint {
  reservedAt: number;
  updatedAt: number;
  requestCount: number;
  inputTokens: string;
  outputTokens: string;
}

/** Per-service usage summed across all buyer channels (paid + free).
    `serviceIdHash` is keccak256(serviceName) — see getServiceMetadataId. */
export interface BuyerUsageServicePoint {
  serviceIdHash: string;
  amountUsdc: string;
  inputTokens: string;
  cachedInputTokens: string;
  outputTokens: string;
  /** Delivered images, video generations and seconds, and speech `input` characters; bigints as strings. */
  outputImages: string;
  videoGenerations: string;
  videoSeconds: string;
  inputCharacters: string;
  requestCount: number;
}

/** Request options; `buyerIdentity` picks the wallet that pays (default: the node's own). */
export interface NodeRequestOptions extends RequestExecutionOptions {
  buyerIdentity?: string;
}

export interface BuyerIdentitySummary {
  name: string;
  address: string;
}

export interface BuyerUsageTotals {
  totalRequests: number;
  totalInputTokens: string;
  totalOutputTokens: string;
  totalSettlements: number;
  uniqueSellers: number;
  activeChannels: number;
  channels: BuyerUsageChannelPoint[];
  services: BuyerUsageServicePoint[];
}

const EMPTY_BUYER_USAGE: BuyerUsageTotals = {
  totalRequests: 0,
  totalInputTokens: '0',
  totalOutputTokens: '0',
  totalSettlements: 0,
  uniqueSellers: 0,
  activeChannels: 0,
  channels: [],
  services: [],
};

const EXTERNAL_VERIFICATION_RESULT_TTL_MS = IDENTITY_HISTORY_TTL_MS;

/** How long one relayer gets exclusive first refusal on a sweep offer before
 *  it passes to the next candidate. The relayer replies 'submitted' right
 *  after its local checks + one Base RPC simulation (~1-2s on healthy RPCs),
 *  so a peer that hasn't answered in 3s isn't going to win the deposit —
 *  move on. */
const DEFAULT_SWEEP_OFFER_TIMEOUT_MS = 3_000;
/** How long after a relayer's 'submitted' the round waits for it to report it could not send the
 *  sweep before counting the sweep as taken. A send the node refuses fails within a second or
 *  two; a healthy relayer usually reports 'confirmed' in that time anyway. */
const SWEEP_SUBMIT_FAILURE_GRACE_MS = 5_000;
/** How long a relayer that accepted a sweep and then failed to submit it is offered none. */
const FAILED_SWEEP_RELAYER_COOLDOWN_MS = 15 * 60_000;
/** How long after accepting a sweep a relayer's failure report still counts against it. */
const SWEEP_OUTCOME_WATCH_MS = 5 * 60_000;
/** Don't offer a sweep whose authorization expires too soon to safely land —
 *  mirrors MIN_REMAINING_VALIDITY_SECS in the seller-side relayer. */
const MIN_SWEEP_DISPATCH_VALIDITY_SECS = 30;
/** How often a running buyer re-checks its stored channels against the chain. */
const BUYER_CHANNEL_RECONCILE_INTERVAL_MS = 5 * 60_000;
/**
 * How long a stop waits for a seller topUp() being mined. One still pending
 * after it is kept in the channel store and resubmitted on the next start.
 */
const SELLER_STOP_TOP_UP_WAIT_MS = 5_000;
/**
 * How long a stop waits for channel-ended calls still running. One that
 * outlasts it keeps its stored notice and is made again on the next start.
 */
const SELLER_STOP_CHANNEL_ENDED_WAIT_MS = 5_000;

/** Verdict on one seller-signed response receipt, emitted as `response-auth`. */
export interface ResponseAuthEvent {
  requestId: string;
  /** The peer the request was sent to (not the receipt's claim). */
  sellerPeerId: string;
  /** The service the request was routed to. */
  advertisedService: string;
  verified: boolean;
  verificationError: string | null;
}

/** `capabilities` without repeats and without any already in `present`, in first-seen order. */
function uniqueCapabilities(capabilities: readonly string[], present: readonly string[] = []): string[] {
  const seen = new Set(present);
  const result: string[] = [];
  for (const capability of capabilities) {
    if (seen.has(capability)) continue;
    seen.add(capability);
    result.push(capability);
  }
  return result;
}

/**
 * A provider's peer capabilities, with its colony-pool capability naming it
 * as buyers see it (its ID under announceProviderIds), so buyers that resolve
 * a pool's service to that ID still encrypt to its workers.
 */
export function providerPeerCapabilities(provider: Provider, announcedName: string): string[] {
  const own = workerE2EProviderCapability(provider.name);
  return (provider.peerCapabilities ?? []).map((capability) =>
    capability === own ? workerE2EProviderCapability(announcedName) : capability);
}

export class AntseedNode extends EventEmitter {
  private _config: NodeConfig;
  private _identity: Identity | null = null;
  private _dht: DHTNode | null = null;
  private _connectionManager: ConnectionManager | null = null;
  private _providers: Provider[] = [];
  /** stop() stopped the registered providers: what their init() opened is released, and only their host can init them again. */
  private _providersStopped = false;
  private _provers: Prover[] = [];
  private _router: Router | null = null;
  private _started = false;
  private _announcer: PeerAnnouncer | null = null;
  /** Set while advertising is paused (e.g. seller wallet out of gas). */
  private _advertisingPausedReason: string | null = null;
  private _peerLookup: PeerLookup | null = null;
  private _muxes = new Map<PeerId, ProxyMux>();
  private _muxConnections = new WeakMap<object, PeerConnection>();
  private _decoders = new Map<PeerId, FrameDecoder>();
  private _keepalives = new Map<PeerId, KeepaliveManager>();
  /** Seller side: closes buyer connections left idle with nothing open on them. */
  private _inboundIdle: InboundIdleTracker | null = null;
  private _inboundIdleSweep: ReturnType<typeof setInterval> | null = null;
  private _nat: NatTraversal | null = null;
  private _metering: MeteringStorage | null = null;
  private _meteringRetention: MeteringRetention | null = null;
  /** Opened for metering retention alone, when payments are off. */
  private _retentionChannelStore: ChannelStore | null = null;
  private _resourceOwnership: ResourceOwnershipStore | null = null;
  private _blockedBuyers = new Set<string>();
  /** Buyers this seller caught signing tokens it never served: refused like blocked ones. */
  private _flaggedBuyers: FlaggedPeers | null = null;
  /** How each service served buyers lately, announced in the seller's metadata. */
  private readonly _servicePerformance = new ServicePerformanceTracker();
  private _receiptGenerator: ReceiptGenerator | null = null;
  private _balanceManager: BalanceManager | null = null;
  private _depositsClient: DepositsClient | null = null;
  private _channelsClient: ChannelsClient | null = null;
  private _freeUsageClient: FreeUsageClient | null = null;
  private _buyerFreeUsageManager: BuyerFreeUsageManager | null = null;
  private _sellerFreeUsageManager: SellerFreeUsageManager | null = null;
  private _sellerFreeTierLimiter: SellerFreeTierLimiter | null = null;
  private _stakingClient: StakingClient | null = null;
  /** Batched reader for the on-chain inputs of the buyer trust score. */
  private _trustSignalsClient: TrustSignalsClient | null = null;
  /** Batched reader for live DIFF verdicts on `AntseedVerificationResults`. */
  private _verificationSignalsClient: VerificationSignalsClient | null = null;
  /** Last good verification read per agent id, keyed by the services it covered. */
  private _verificationStatusCache = new Map<number, AgentVerdicts>();
  private _sellerAddressResolver: SellerAddressResolver | null = null;
  private _identityClient: IdentityClient | null = null;
  private _paymentMuxes = new Map<PeerId, PaymentMux>();
  private _verificationMuxes = new Map<PeerId, VerificationMux>();
  private _sweepMuxes = new Map<PeerId, SweepMux>();
  /** Relayers whose accepted sweep then failed on-chain (a stuck wallet, say), until when they are skipped. */
  private _failedSweepRelayers = new Map<PeerId, number>();
  private _peerCapabilities = new Map<PeerId, Set<string>>();
  /** Buyer identities beyond the default one, by name. */
  private _buyerIdentities = new Map<string, BuyerIdentityContext>();
  /** Seller-side deposit-sweep relayer (initialized when configured + enabled). */
  private _depositRelayer: DepositRelayer | null = null;
  /** Settles or closes a buyer's channel when its metering session goes idle; removed on stop. */
  private _settleOnIdle: ((info: { buyerPeerId: string; reason: string }) => void) | null = null;
  /** Seller-side request handler (provider matching, execution, load tracking). */
  private _sellerHandler: SellerRequestHandler | null = null;
  /** Buyer-side payment manager (initialized when buyer has payment config). */
  private _buyerPaymentManager: BuyerPaymentManager | null = null;
  /** Buyer-side payment negotiation (402 handling, SpendingAuth, cost tracking). */
  private _buyerNegotiator: BuyerPaymentNegotiator | null = null;
  /** Background chain-RPC reachability monitor (created when payments are configured). */
  private _rpcHealth: RpcHealthMonitor | null = null;
  /** Buyer-side request execution (streaming, timeouts, 402 retry). */
  private _buyerHandler: BuyerRequestHandler | null = null;
  /** Seller-side payment manager (initialized when seller has payment config). */
  private _sellerPaymentManager: SellerPaymentManager | null = null;
  /** This seller's colony pool contract, once a channel of it ended without the pool's close. */
  /** Per pool contract: an ended channel's hold is in the pool it was reserved for. */
  private readonly _colonyPoolClients = new Map<string, ColonyPoolClient>();
  /** Shared channel store for payment persistence. */
  private _channelStore: ChannelStore | null = null;
  /** Buyer-side response authentication storage. */
  private _verificationStorage: VerificationStorage | null = null;
  /** Buyer-side plaintext evidence sampler for verified response auths. */
  private _verificationSampler: VerificationSampler | null = null;
  /** Background pruning that keeps verification.db and the evidence samples bounded. */
  private _verificationRetention: VerificationRetention | null = null;
  /** Periodic timeout checker interval. */
  private _timeoutCheckerInterval: ReturnType<typeof setInterval> | null = null;
  private _buyerReconcileTimer: ReturnType<typeof setInterval> | null = null;
  private readonly _buyerReconcileRuns = new Set<Promise<void>>();
  /** Set while stop() runs, so no trigger starts a reconcile pass after the drain. */
  private _stopping = false;
  /** Block cursor for CloseRequested event polling. */
  private _closeRequestedFromBlock: number = 0;
  /** Seller session lifecycle tracking (metering, settlement). */
  private _sessionTracker: SellerSessionTracker | null = null;
  /** Buyer-side background full discovery sweep, if one is running. */
  private _backgroundPeerDiscoveryPromise: Promise<PeerInfo[]> | null = null;
  /** Serializes non-blocking on-chain enrichment for incrementally discovered peers. */
  private _partialPeerEnrichmentChain: Promise<void> = Promise.resolve();
  /**
   * Partially discovered peers waiting for on-chain enrichment. DHT partial
   * batches that arrive while a read is in flight accumulate here and are
   * read together in the next pass, so a sweep costs one batched read per
   * pass instead of one per partial batch.
   */
  private _pendingPartialEnrichment = new Map<PeerId, PeerInfo>();
  /**
   * Last on-chain trust read per peer (null = no agent id). Discovery builds
   * fresh PeerInfo objects every cycle, so freshness is tracked here rather
   * than on the objects; peers read within ON_CHAIN_STATS_TTL_MS skip both
   * the seller-address resolution and the chain read.
   */
  private _onChainStatsCache = new Map<PeerId, ChainRead>();
  /** Serializes non-blocking external claim verification for discovered peers. */
  private _externalVerificationChain: Promise<void> = Promise.resolve();
  private _identityHistoryCollector: IdentityHistoryCollector | undefined;
  private _externalVerificationCache = new Map<PeerId, {
    claimsKey: string;
    checkedAtMs: number;
    seq: number;
    results: PeerVerificationResults;
  }>();
  private _externalVerificationInFlight = new Set<string>();

  constructor(config: NodeConfig) {
    super();
    const retentionDays = config.meteringRetentionDays;
    if (retentionDays !== undefined && !(Number.isInteger(retentionDays) && retentionDays >= 1)) {
      throw new Error(`meteringRetentionDays must be an integer >= 1, got ${retentionDays}`);
    }
    this._config = config;
    this.setBlockedBuyers(config.blockedBuyers ?? []);
  }

  /**
   * Replace the buyer peer IDs this seller refuses. Requests from them get 403 `buyer_blocked` (the free
   * `/v1/models` listing stays open) and emit `request:blocked`. Takes effect on the next request.
   */
  setBlockedBuyers(peerIds: string[]): void {
    this._blockedBuyers = new Set(peerIds.map(normalizePeerId).filter(Boolean));
  }

  get peerId(): string | null {
    return this._identity?.peerId ?? null;
  }

  get identity(): Identity | null {
    return this._identity;
  }

  registerProvider(provider: Provider): void {
    this._providers.push(provider);
  }

  /**
   * Re-sign the advertised seller metadata snapshot without a DHT announce.
   * Call after mutating a provider's `services` at runtime (e.g. when the
   * model health checker marks a service failing or recovered) so the next
   * `GET /metadata` fetch reflects the change immediately.
   */
  async refreshSellerMetadata(): Promise<void> {
    await this._announcer?.refreshMetadata();
  }

  /**
   * Stop announcing this seller to the DHT and re-sign the metadata snapshot
   * with zero providers, so buyers stop discovering a peer that cannot
   * actually serve (e.g. its wallet has no ETH to fund settlement). The
   * `/metadata` endpoint reflects the pause immediately; already-published
   * DHT entries age out on the buyer's staleness cutoff.
   */
  async pauseAdvertising(reason: string): Promise<void> {
    this._advertisingPausedReason = reason;
    this._announcer?.stopPeriodicAnnounce();
    await this._announcer?.refreshMetadata();
  }

  /** Resume DHT announcements after `pauseAdvertising` (announces immediately). */
  resumeAdvertising(): void {
    if (this._advertisingPausedReason === null) return;
    this._advertisingPausedReason = null;
    this._announcer?.startPeriodicAnnounce();
  }

  /** Why advertising is currently paused, or null when advertising normally. */
  get advertisingPausedReason(): string | null {
    return this._advertisingPausedReason;
  }

  /** Register an embedded verifier prover (serves reserved attestation requests). */
  registerProver(prover: Prover): void {
    this._provers.push(prover);
  }

  setRouter(router: Router): void {
    this._router = router;
  }

  get router(): Router | null {
    return this._router;
  }

  /** Buyer-side payment manager (null if payments not enabled or not in buyer mode). */
  get buyerPaymentManager(): BuyerPaymentManager | null {
    return this._buyerPaymentManager;
  }

  /** Buyer-side payment negotiator (null if payments not configured for buyer). */
  get buyerNegotiator(): BuyerPaymentNegotiator | null {
    return this._buyerNegotiator;
  }

  /**
   * Live payments status for control planes and UIs. Payments stay enabled
   * while the chain RPC is unreachable — buyer authorization is signed
   * off-chain — so `rpc.state` is a health signal, not an on/off switch.
   */
  getPaymentsStatus(): {
    configured: boolean;
    buyerActive: boolean;
    sellerActive: boolean;
    chainId: number | null;
    rpc: RpcHealthStatus | null;
  } {
    const payments = this._config.payments;
    return {
      configured: payments?.enabled === true,
      buyerActive: this._buyerNegotiator !== null,
      sellerActive: this._sellerPaymentManager !== null,
      chainId: payments?.chainId ?? null,
      rpc: this._rpcHealth?.status() ?? null,
    };
  }

  /** Actual DHT port after binding (0 means not started). */
  get dhtPort(): number {
    return this._dht?.getPort() ?? 0;
  }

  /** DHT routing-table size — stays 0 when UDP is blocked or there is no internet. */
  get dhtNodeCount(): number {
    return this._dht?.getNodeCount() ?? 0;
  }

  /** Actual signaling/connection port after binding (0 means not started). */
  get signalingPort(): number {
    return this._connectionManager?.getListeningPort() ?? 0;
  }

  /** ERC-8004 IdentityRegistry client (null if not configured). */
  get identityClient(): IdentityClient | null {
    return this._identityClient;
  }

  /** AntseedFreeUsage client (null if not configured). */
  get freeUsageClient(): FreeUsageClient | null {
    return this._freeUsageClient;
  }

  /** Buyer-side free usage manager (null if free usage is not configured). */
  get buyerFreeUsageManager(): BuyerFreeUsageManager | null {
    return this._buyerFreeUsageManager;
  }

  /** Seller-side free usage manager (null if free usage is not configured). */
  get sellerFreeUsageManager(): SellerFreeUsageManager | null {
    return this._sellerFreeUsageManager;
  }

  /** Current connection state for a peer if a connection exists, otherwise null. */
  getPeerConnectionState(peerId: PeerId): ConnectionState | null {
    return this._connectionManager?.getConnection(peerId)?.state ?? null;
  }

  /**
   * Session hash of the encrypted TCP connection to a peer (see PeerConnection.channelBinding),
   * for the default buyer identity or a named one, else null.
   */
  getChannelBinding(peerId: PeerId, buyerIdentity?: string): string | null {
    const context = this._buyerContext(buyerIdentity);
    if (context) return context.getChannelBinding(peerId);
    return this._connectionManager?.getConnection(peerId)?.channelBinding ?? null;
  }

  /**
   * Active seller sessions currently tracked in-memory.
   * Includes open sessions before they are finalized/settled.
   */
  getActiveSellerSessions(): SellerSessionSnapshot[] {
    return this._sessionTracker?.getActiveSessions() ?? [];
  }

  /** Number of active in-memory seller channels that are not currently settling. */
  getActiveSellerChannelCount(): number {
    return this._sessionTracker?.getActiveChannelCount() ?? 0;
  }

  async start(): Promise<void> {
    if (this._started) {
      throw new Error("Node already started");
    }
    // A provider stopped by an earlier stop() (also a failed start's) would serve from what it closed.
    if (this._providersStopped) {
      throw new Error("This node stopped its providers; start a new node with freshly initialized providers");
    }
    this._stopping = false;

    const dataDir = this._config.dataDir ?? join(homedir(), ".antseed");

    // Load or create identity
    this._identity = this._config.identity ?? await loadOrCreateIdentity(this._config.identityStore ?? dataDir);
    debugLog(`[Node] Identity loaded: ${this._identity.peerId.slice(0, 12)}...`);

    // Determine bootstrap nodes — merge official + any user-configured nodes unless
    // noOfficialBootstrap is set (e.g. isolated local testing).
    const bootstrapNodes = toBootstrapConfig(
      this._config.noOfficialBootstrap
        ? (this._config.bootstrapNodes ?? [])
        : mergeBootstrapNodes(OFFICIAL_BOOTSTRAP_NODES, this._config.bootstrapNodes ?? [])
    );
    debugLog(`[Node] Starting as ${this._config.role} with ${bootstrapNodes.length} bootstrap node(s)`);

    try {
      if (this._config.role === "seller") {
        await this._startSeller(bootstrapNodes);
        this._startMeteringRetention(dataDir);
      } else {
        await this._startBuyer(bootstrapNodes);
      }
    } catch (error) {
      // A start that fails partway (say the DHT after the payment store and
      // RPC monitor) releases what it opened, so a retry starts clean. That
      // stops its providers too: a seller retries with a new node and providers.
      this._started = true;
      await this.stop().catch((err: unknown) => {
        debugWarn(`[Node] Cleanup after a failed start failed: ${err instanceof Error ? err.message : err}`);
      });
      throw error;
    }

    this._started = true;
    debugLog(`[Node] Started successfully`);
    this.emit("started");
  }

  async stop(): Promise<void> {
    if (!this._started) {
      return;
    }

    // Before the drain below: an RPC probe still in flight can report ready
    // after it and would otherwise start a pass against the closing store.
    this._stopping = true;
    if (this._buyerReconcileTimer) {
      clearInterval(this._buyerReconcileTimer);
      this._buyerReconcileTimer = null;
    }
    // First, so no prune pass starts while the rest shuts down.
    await this._stopMeteringRetention();

    const extraIdentities = [...this._buyerIdentities.values()];
    this._buyerIdentities.clear();
    await Promise.all(extraIdentities.map((context) => context.stop().catch((err: unknown) => {
      debugWarn(`[Node] Failed to stop buyer identity "${context.name}": ${err instanceof Error ? err.message : err}`);
    })));

    // Give in-transit NeedAuth messages time to arrive on the DataChannel,
    // then wait for their handlers to finish. This ensures the seller has a
    // valid SpendingAuth for settlement before we close the connection.
    if (this._buyerNegotiator) {
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      await this._buyerNegotiator.drainPendingNeedAuth();
    }
    // A reconcile run writes the channel store, which is closed below.
    while (this._buyerReconcileRuns.size > 0) {
      await Promise.all([...this._buyerReconcileRuns]);
    }

    // End all active buyer payment sessions before shutdown
    if (this._buyerNegotiator) {
      this._buyerNegotiator.cleanup();
    }
    if (this._rpcHealth) {
      this._rpcHealth.stop();
      this._rpcHealth = null;
    }
    if (this._sellerFreeUsageManager) {
      await this._sellerFreeUsageManager.stop();
    }

    if (this._sessionTracker) {
      await this._sessionTracker.finalizeAllSessions("node-stop");
      this._sessionTracker.clearTimers();
    }
    if (this._sellerHandler) {
      this._sellerHandler.clearMetadataRefreshTimer();
      this._sellerHandler = null;
    }

    // Remove NAT port mappings
    if (this._nat) {
      await this._nat.cleanup();
      this._nat = null;
    }

    // Stop announcer
    if (this._announcer) {
      this._announcer.stopPeriodicAnnounce();
      this._announcer = null;
    }

    // Stop all keepalive managers
    for (const keepalive of this._keepalives.values()) {
      keepalive.stop();
    }
    this._keepalives.clear();

    // Close all proxy muxes
    this._muxes.clear();
    this._paymentMuxes.clear();
    this._peerCapabilities.clear();
    for (const verificationMux of this._verificationMuxes.values()) {
      verificationMux.close();
    }
    this._verificationMuxes.clear();
    this._decoders.clear();

    // Close all connections
    if (this._connectionManager) {
      this._connectionManager.closeAll();
      this._connectionManager = null;
    }
    this._sellerPaymentManager?.markConnectionsClosed();

    // A top-up being mined lifts the ceiling over work already served: give
    // it a moment to land now that no new work can arrive.
    if (this._sellerPaymentManager) {
      await this._sellerPaymentManager.waitForRunningTopUps(SELLER_STOP_TOP_UP_WAIT_MS);
      // A channel-ended call still running would write to the channel store closed below.
      await this._sellerPaymentManager.stopChannelEndedCalls(SELLER_STOP_CHANNEL_ENDED_WAIT_MS);
    }

    // Providers last among the seller's parts: no request can reach them now.
    if (this._providers.some((provider) => provider.stop)) this._providersStopped = true;
    await Promise.all(this._providers.map((provider) => provider.stop?.().catch((err: unknown) => {
      debugWarn(`[Node] Failed to stop provider "${provider.name}": ${err instanceof Error ? err.message : err}`);
    })));

    // Stop DHT
    if (this._dht) {
      await this._dht.stop();
      this._dht = null;
    }

    if (this._balanceManager) {
      try {
        const dataDir = this._config.dataDir ?? join(homedir(), ".antseed");
        await this._balanceManager.save(join(dataDir, "payments"));
      } catch (err) {
        debugWarn(`[Node] Failed to persist payment balances: ${err instanceof Error ? err.message : err}`);
      }
    }

    if (this._metering) {
      try {
        this._metering.close();
      } catch {
        // ignore close errors
      }
      this._metering = null;
    }

    if (this._resourceOwnership) {
      try {
        this._resourceOwnership.close();
      } catch {
        // ignore close errors
      }
      this._resourceOwnership = null;
    }

    // A prune pass in progress is aborted and awaited before its store closes.
    if (this._verificationRetention) {
      await this._verificationRetention.stop();
      this._verificationRetention = null;
    }
    if (this._verificationStorage) {
      try {
        this._verificationStorage.close();
      } catch {
        // ignore close errors
      }
      this._verificationStorage = null;
    }
    this._verificationSampler = null;

    if (this._timeoutCheckerInterval) {
      clearInterval(this._timeoutCheckerInterval);
      this._timeoutCheckerInterval = null;
    }

    if (this._inboundIdleSweep) {
      clearInterval(this._inboundIdleSweep);
      this._inboundIdleSweep = null;
    }
    this._inboundIdle = null;

    if (this._channelStore) {
      try {
        this._channelStore.close();
      } catch {
        // ignore close errors
      }
      this._channelStore = null;
    }

    this._peerLookup = null;
    this._receiptGenerator = null;
    this._balanceManager = null;
    this._depositsClient = null;
    this._channelsClient = null;
    this._freeUsageClient = null;
    this._buyerFreeUsageManager = null;
    this._sellerFreeUsageManager = null;
    this._sellerFreeTierLimiter = null;
    this._stakingClient = null;
    this._trustSignalsClient = null;
    this._verificationSignalsClient = null;
    this._verificationStatusCache.clear();
    this._onChainStatsCache.clear();
    this._pendingPartialEnrichment.clear();
    this._identityClient = null;
    this._sellerAddressResolver = null;
    this._buyerPaymentManager = null;
    this._buyerNegotiator = null;
    this._buyerHandler = null;
    this._backgroundPeerDiscoveryPromise = null;
    this._sellerPaymentManager = null;
    if (this._settleOnIdle) {
      this.off("session:finalized", this._settleOnIdle);
      this._settleOnIdle = null;
    }
    this._depositRelayer = null;
    this._advertisingPausedReason = null;
    this._sessionTracker = null;
    this._started = false;
    this.emit("stopped");
  }

  async discoverPeers(service?: string): Promise<PeerInfo[]> {
    if (!this._peerLookup) {
      throw buyerFault("Node not started or not in buyer mode", "node-not-started");
    }

    debugLog(`[Node] Discovering peers (service: "${service ?? "*"}")...`);
    debugLog(`[Node] Discovery plan: wildcard warmup + budgeted sequential subnet shard lookups (${SUBNET_COUNT} total) + parallel metadata resolve; exhaustive sweep continues in background`);

    // Always enumerate via subnet+wildcard. Service filtering is metadata
    // driven — announcing per-service DHT topics did O(services) work per
    // reannounce cycle, recreated the K-closest saturation problem on every
    // popular service infohash, and was already an opportunistic optimisation
    // (the production proxy never used it; the CLI always re-filtered
    // metadata-side anyway). The signed metadata document carries the full
    // service catalog, so we filter against that after enumeration.
    const results = await this._peerLookup.findAll();
    debugLog(`[Node] DHT returned ${results.length} foreground result(s)`);
    this._startBackgroundPeerDiscoverySweep();
    return this._lookupResultsToPeerInfos(results, service);
  }

  private async _lookupResultsToPeerInfos(results: LookupResult[], service?: string): Promise<PeerInfo[]> {
    // Deduplicate by peerId (DHT can return the same peer from multiple topic
    // lookups, and from old endpoints after it moved hosts)
    const peers = preferFreshestResultPerPeer(results).map((r) => this._lookupResultToPeerInfo(r));

    const filtered = service ? peers.filter((p) => peerOffersService(p, service)) : peers;
    this._attachCachedExternalVerificationResults(filtered);
    this._queueExternalVerification(filtered);

    // On-chain enrichment runs after the metadata filter so we don't waste
    // RPC calls on peers we'll discard.
    await this._enrichPeersWithOnChainStats(filtered);

    for (const p of filtered) {
      debugLog(`[Node]   peer ${p.peerId.slice(0, 12)}... providers=[${p.providers.join(",")}] addr=${p.publicAddress ?? "?"}`);
    }
    return filtered;
  }

  private _warnMeteringRetention(message: string): void {
    debugWarn(`[Node] Metering retention: ${message}`);
    try {
      this.emit('metering:retention-warning', { message });
    } catch {
      // A listener's own error must not fail the start or a pass.
      debugWarn('[Node] A metering:retention-warning listener threw');
    }
  }

  /**
   * Prune metering records past `meteringRetentionDays`. Needs the channel
   * store, to tell which buyers may still have an open channel: with payments
   * off it is opened for this alone (a free-only seller may still hold the
   * channels of an earlier paid run). If it cannot be opened, everything is kept.
   */
  private _startMeteringRetention(dataDir: string): void {
    const retentionDays = this._config.meteringRetentionDays;
    if (retentionDays === undefined) return;
    if (!this._metering) {
      this._warnMeteringRetention('not running, metering.db could not be opened');
      return;
    }
    if (!this._channelStore) {
      try {
        this._retentionChannelStore = new ChannelStore(join(dataDir, "payments"));
      } catch (err) {
        this._warnMeteringRetention(
          `not running, so all records are kept: the local payment channel store could not be opened (${err instanceof Error ? err.message : String(err)})`,
        );
        return;
      }
    }
    const channels = (this._channelStore ?? this._retentionChannelStore)!;
    this._meteringRetention = new MeteringRetention({
      metering: this._metering,
      retentionDays,
      openChannelBuyers: () => channels.getUnresolvedPeerIds(CHANNEL_ROLE.SELLER),
      liveSessionIds: () => this._sessionTracker?.getActiveSessionIds() ?? [],
      channelHistoryStart: () => channels.getHistoryStart(),
      onWarning: (message) => this._warnMeteringRetention(message),
    });
    this._meteringRetention.start();
  }

  /** A prune pass in progress is aborted and awaited, so its stores can be closed. */
  private async _stopMeteringRetention(): Promise<void> {
    await this._meteringRetention?.stop();
    this._meteringRetention = null;
    try {
      this._retentionChannelStore?.close();
    } catch {
      // ignore close errors
    }
    this._retentionChannelStore = null;
  }

  startBackgroundPeerDiscoverySweep(): void {
    this._startBackgroundPeerDiscoverySweep();
  }

  /**
   * True when discovery last dropped validly signed seller metadata only for
   * its timestamp (see `PeerLookup.clockSkewSuspected`). A clock that is off,
   * here or on the sellers, is a possible cause, not a proven one.
   */
  get discoveryClockSkewSuspected(): boolean {
    return this._peerLookup?.clockSkewSuspected ?? false;
  }

  /** The exhaustive discovery sweep in progress (it resolves when the sweep ends), or null when none is running. */
  get peerDiscoverySweep(): Promise<PeerInfo[]> | null {
    return this._backgroundPeerDiscoveryPromise;
  }

  private _startBackgroundPeerDiscoverySweep(): void {
    if (!this._peerLookup || this._backgroundPeerDiscoveryPromise) {
      return;
    }
    const peerLookup = this._peerLookup;
    const emittedPeerIds = new Set<string>();
    debugLog(`[Node] Starting background exhaustive peer discovery sweep`);
    this._backgroundPeerDiscoveryPromise = (async () => {
      const results = await peerLookup.findAllExhaustive(async (partialResults, context) => {
        if (partialResults.length === 0) return;
        const peers: PeerInfo[] = [];
        for (const result of partialResults) {
          const peer = this._lookupResultToPeerInfo(result);
          if (emittedPeerIds.has(peer.peerId)) continue;
          emittedPeerIds.add(peer.peerId);
          peers.push(peer);
        }
        if (peers.length === 0) return;
        debugLog(
          `[Node] Background DHT partial ${context.phase}`
          + `${context.subnet !== undefined ? ` ${context.subnet}/${SUBNET_COUNT - 1}` : ""}`
          + ` emitted ${peers.length} peer(s) from ${context.endpointCount} endpoint(s)`,
        );
        this._attachCachedExternalVerificationResults(peers);
        this.emit("peers:discovered", peers);
        this._queueExternalVerification(peers);
        this._queuePartialPeerEnrichment(peers);
      });
      debugLog(`[Node] Background DHT sweep returned ${results.length} result(s)`);
      const peers = await this._lookupResultsToPeerInfos(results);
      this.emit("peers:discovered", peers);
      return peers;
    })().catch((err) => {
      debugWarn(`[Node] Background DHT sweep failed: ${err instanceof Error ? err.message : err}`);
      return [];
    }).finally(() => {
      this._backgroundPeerDiscoveryPromise = null;
    });
  }

  private _queuePartialPeerEnrichment(peers: PeerInfo[]): void {
    if (peers.length === 0 || !this._trustSignalsClient) {
      return;
    }
    const wasEmpty = this._pendingPartialEnrichment.size === 0;
    for (const peer of peers) this._pendingPartialEnrichment.set(peer.peerId, peer);
    // A pass is already queued and will pick these peers up with the rest.
    if (!wasEmpty) return;
    this._partialPeerEnrichmentChain = this._partialPeerEnrichmentChain.then(async () => {
      const peersToEnrich = [...this._pendingPartialEnrichment.values()];
      this._pendingPartialEnrichment.clear();
      if (!this._started || !this._trustSignalsClient || peersToEnrich.length === 0) {
        return;
      }
      await this._enrichPeersWithOnChainStats(peersToEnrich);
      if (!this._started) {
        return;
      }
      const enriched = peersToEnrich.filter((peer) => typeof peer.onChainStatsFetchedAt === "number" || "onChainReputationScore" in peer);
      if (enriched.length === 0) {
        return;
      }
      debugLog(`[Node] Background DHT partial on-chain enrichment emitted ${enriched.length} peer(s)`);
      this.emit("peers:discovered", enriched);
    }).catch((err) => {
      debugWarn(`[Node] Background DHT partial on-chain enrichment failed: ${err instanceof Error ? err.message : err}`);
    });
  }

  /** The cached check of the peer's claims while it is valid. One from before the clock was set back would not score until the clock catches up. */
  private _cachedExternalVerification(peer: PeerInfo, claimsKey: string, nowMs: number) {
    const cached = this._externalVerificationCache.get(peer.peerId);
    const valid = cached?.claimsKey === claimsKey && cached.checkedAtMs <= nowMs && nowMs - cached.checkedAtMs < EXTERNAL_VERIFICATION_RESULT_TTL_MS;
    return valid ? cached : undefined;
  }

  private _attachCachedExternalVerificationResults(peers: PeerInfo[]): void {
    const nowMs = Date.now();
    for (const peer of peers) {
      const claimsKey = this._externalVerificationClaimsKey(peer);
      if (!claimsKey) continue;
      const cached = this._cachedExternalVerification(peer, claimsKey, nowMs);
      if (!cached) continue;
      peer.verificationResults = cached.results;
      setPeerReadOrder(peer, { proofs: { defaultSeq: cached.seq } });
    }
  }

  private _queueExternalVerification(peers: PeerInfo[]): void {
    const queued: PeerInfo[] = [];
    const nowMs = Date.now();
    for (const peer of peers) {
      if (this._externalVerificationInFlight.size >= 512) break;
      const claimsKey = this._externalVerificationClaimsKey(peer);
      if (!claimsKey) continue;
      const cacheKey = `${peer.peerId}:${claimsKey}`;
      if (this._externalVerificationInFlight.has(cacheKey)) continue;
      if (this._cachedExternalVerification(peer, claimsKey, nowMs)) continue;
      this._externalVerificationInFlight.add(cacheKey);
      queued.push(peer);
    }
    if (queued.length === 0) return;

    this._externalVerificationChain = this._externalVerificationChain.then(async () => {
      if (!this._started) return;
      const verifiedPeers = await this._verifyExternalClaimsForPeers(queued);
      if (!this._started || verifiedPeers.length === 0) return;
      debugLog(`[Node] External verification emitted ${verifiedPeers.length} peer update(s)`);
      this.emit("peers:discovered", verifiedPeers);
    }).catch((err) => {
      debugWarn(`[Node] External verification failed: ${err instanceof Error ? err.message : err}`);
    }).finally(() => {
      for (const peer of queued) {
        const claimsKey = this._externalVerificationClaimsKey(peer);
        if (claimsKey) {
          this._externalVerificationInFlight.delete(`${peer.peerId}:${claimsKey}`);
        }
      }
    });
  }

  private async _verifyExternalClaimsForPeers(peers: PeerInfo[]): Promise<PeerInfo[]> {
    const queue = peers.slice();
    const verifiedPeers: PeerInfo[] = [];
    const EXTERNAL_VERIFICATION_CONCURRENCY = 2;
    const workers = Array.from({ length: Math.min(EXTERNAL_VERIFICATION_CONCURRENCY, queue.length) }, async () => {
      for (;;) {
        const peer = queue.shift();
        if (!peer) return;
        const verified = await this._verifyExternalClaimsForPeer(peer);
        if (verified) {
          verifiedPeers.push(verified);
        }
      }
    });
    await Promise.all(workers);
    return verifiedPeers;
  }

  private async _verifyExternalClaimsForPeer(peer: PeerInfo): Promise<PeerInfo | null> {
    const metadata = peer.metadata;
    const claimsKey = this._externalVerificationClaimsKey(peer);
    if (!metadata || !claimsKey) return null;

    const seq = nextReadSeq();
    try {
      const [domains, github] = await Promise.all([
        verifyPeerMetadataDomains(metadata),
        verifyPeerMetadataGithub(metadata),
      ]);
      const checkedAtMs = Date.now();
      const allResults = [...domains, ...github];
      const results: PeerVerificationResults = {
        verified: allResults.length > 0 && allResults.every((result) => result.verified),
        checkedAtMs,
        domains,
        github,
      };
      this._identityHistoryCollector ??= new IdentityHistoryCollector();
      results.identityHistory = await this._identityHistoryCollector.collect(results);
      if (this._externalVerificationCache.size >= 512) {
        this._externalVerificationCache.delete(this._externalVerificationCache.keys().next().value!);
      }
      this._externalVerificationCache.set(peer.peerId, {
        claimsKey,
        checkedAtMs,
        seq,
        results,
      });
      peer.verificationResults = results;
      setPeerReadOrder(peer, { proofs: { defaultSeq: seq } });
      // The check can outlast the chain reads this peer came with: later ones count.
      const read = this._freshOnChainStats(peer);
      const wash = this._cachedChainRead(peer)?.wash;
      const order = getPeerReadOrder(peer);
      const isLater = (at: number, readSeq: number, knownAt: number | undefined, knownSeq: number | undefined): boolean =>
        knownSeq === undefined ? at > (knownAt ?? 0) : readSeq > knownSeq;
      const [chainAt, chainSeq] = order?.wash === undefined ? [peer.onChainStatsFetchedAt, order?.chainStats] : [peer.onChainWashFetchedAt, order.wash];
      if (read && isLater(lastReadAt(read), lastReadSeq(read), chainAt, chainSeq)) applyChainRead(peer, read);
      else if (wash && isLater(wash.fetchedAt, wash.seq, chainAt, chainSeq)) applyWashRead(peer, wash);
      const known = peer.onChainAgentId === undefined ? undefined : this._verificationStatusCache.get(peer.onChainAgentId);
      const verdicts = known && liveVerdicts(known, Date.now());
      const services = advertisedVerificationKeys(peer);
      // As they are now: a chain read above can have moved the peer to another agent id.
      const verdictSeq = getPeerReadOrder(peer)?.verdict?.seq;
      if (verdicts && isLater(verdicts.fetchedAt, getVerdictOrder(verdicts)?.seq ?? 0, peer.onChainVerificationFetchedAt, verdictSeq)
        && services.length > 0 && services.every((service) => verdicts.services.some((check) => check.service === service))) {
        applyVerdicts(peer, services, verdicts);
      }
      // Until the chain has answered for this peer, identity points alone would score it too low.
      if (!this._trustSignalsClient || peer.onChainStatsFetchedAt !== undefined || peer.onChainWashFlagged) applyTrust(peer);
      return peer;
    } catch (err) {
      debugWarn(`[Node] External verification failed for ${peer.peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  private _externalVerificationClaimsKey(peer: PeerInfo): string | null {
    const verifications = peer.metadata?.verifications;
    const domainCount = verifications?.domains?.length ?? 0;
    const githubCount = verifications?.github?.length ?? 0;
    if (domainCount + githubCount === 0) return null;
    return JSON.stringify({
      domains: verifications?.domains ?? [],
      github: verifications?.github ?? [],
    });
  }

  /**
   * Look up a single peer by its peerId via the per-peer DHT topic.
   * Much cheaper and more deterministic than walking the wildcard topic:
   * one infohash lookup, return the first endpoint that serves matching
   * signed metadata. Falls back to wildcard discovery for compatibility with
   * old sellers that do not announce per-peer topics yet.
   * Returns `null` if the peer is not currently announcing
   * (or if its metadata is stale / signature-invalid).
   *
   * The returned `PeerInfo` is on-chain-enriched the same way `discoverPeers`
   * enriches its results, so volume / last-settled / ghost counts are
   * available when chain RPC is configured.
   */
  async findPeer(peerId: string, options?: { awaitExternalVerification?: boolean }): Promise<PeerInfo | null> {
    if (!this._peerLookup) {
      throw buyerFault("Node not started or not in buyer mode", "node-not-started");
    }
    const normalized = peerId.trim().toLowerCase().replace(/^0x/, "");
    if (!/^[0-9a-f]{40}$/.test(normalized)) {
      return null;
    }

    debugLog(`[Node] findPeer(${normalized.slice(0, 12)}...) via per-peer DHT topic`);
    let results = await this._peerLookup.findByPeerId(normalized);
    if (results.length === 0) {
      debugLog(`[Node]   per-peer topic empty; falling back to wildcard scan`);
      results = (await this._peerLookup.findAll()).filter(
        (r) => r.metadata.peerId.toLowerCase() === normalized,
      );
      if (results.length === 0) {
        debugLog(`[Node]   wildcard fallback empty; not found`);
        return null;
      }
    }

    // Multiple endpoints can legitimately announce for the same peerId
    // (multi-homed seller). The lookup already filtered to those whose
    // served metadata matches the id; pick the freshest by timestamp.
    const best = results.reduce((acc, r) =>
      r.metadata.timestamp > acc.metadata.timestamp ? r : acc,
    );
    const peer = this._lookupResultToPeerInfo(best);
    this._attachCachedExternalVerificationResults([peer]);
    if (options?.awaitExternalVerification && !peer.verificationResults && this._externalVerificationClaimsKey(peer)) {
      await this._verifyExternalClaimsForPeer(peer);
    } else {
      this._queueExternalVerification([peer]);
    }
    await this._enrichPeersWithOnChainStats([peer]);
    return peer;
  }

  /**
   * Verify claimed on-chain stats against actual contract data, and
   * populate volume / last-settled which are never announced by sellers.
   *
   * Every stale peer is read in one batched pass (two Multicall3 round
   * trips via TrustSignalsClient), and peers read within
   * ON_CHAIN_STATS_TTL_MS are served from `_onChainStatsCache`, so RPC usage
   * is bounded by the refresh interval rather than by the peer count or the
   * number of discovery batches.
   *
   * Mutates the supplied peers in place. No-op when chain clients aren't
   * configured — callers can safely invoke this regardless.
   */
  private async _enrichPeersWithOnChainStats(peers: PeerInfo[]): Promise<void> {
    await this._enrichPeersWithTrustSignals(peers);
    await this._enrichPeersWithVerificationStatus(peers);
  }

  /**
   * Mark each peer's services that have a live DIFF verdict on
   * `AntseedVerificationResults` (`onChainDiffServices`). Needs the agent id from the
   * trust read. Reads are batched and cached per agent for
   * VERIFICATION_STATUS_TTL_MS; a failed read reuses the last good one for up
   * to VERIFICATION_STATUS_STALE_MAX_MS and otherwise leaves the peer
   * unmarked, so an RPC outage never penalizes anyone.
   */
  private async _enrichPeersWithVerificationStatus(peers: PeerInfo[]): Promise<void> {
    const client = this._verificationSignalsClient;
    if (!client || peers.length === 0) return;
    const nowMs = Date.now();
    const targets: Array<{ peer: PeerInfo; agentId: number; services: string[] }> = [];
    const servicesByAgent = new Map<number, Set<string>>();
    for (const peer of peers) {
      const agentId = peer.onChainAgentId;
      if (typeof agentId !== 'number' || !Number.isSafeInteger(agentId) || agentId <= 0) continue;
      const services = advertisedVerificationKeys(peer);
      if (services.length === 0) continue;
      targets.push({ peer, agentId, services });
      const agentServices = servicesByAgent.get(agentId) ?? new Set<string>();
      for (const service of services) agentServices.add(service);
      servicesByAgent.set(agentId, agentServices);
    }
    if (targets.length === 0) return;
    const staleAgents = new Set<number>();
    for (const target of targets) {
      const cached = this._verificationStatusCache.get(target.agentId);
      // Peers sharing an agent id can advertise different services; recent checks of all of this
      // peer's services answer it too.
      const recent = new Set(cached?.services.filter((check) => isRecentRead(check.fetchedAt, nowMs, VERIFICATION_STATUS_TTL_MS)).map((check) => check.service));
      if (cached && isRecentRead(cached.fetchedAt, nowMs, VERIFICATION_STATUS_TTL_MS) && target.services.every((service) => recent.has(service))) {
        // Its multiplier can be of an earlier read, and expire before the rest.
        applyVerdicts(target.peer, target.services, liveVerdicts(cached, nowMs) ?? cached);
        continue;
      }
      staleAgents.add(target.agentId);
    }
    if (staleAgents.size === 0) return;
    // One refresh covers every service any peer of that agent needs, including peers just
    // answered from the cache.
    const queries = [...staleAgents].map((agentId) => ({ agentId, services: [...servicesByAgent.get(agentId) ?? []] }));
    const seq = nextReadSeq();
    const fetchedAt = Date.now();
    let read: Map<number, ServiceVerdicts> = new Map();
    try {
      read = await client.readServiceVerdicts(queries);
    } catch (err) {
      debugWarn(`[Node] On-chain verification read failed: ${err instanceof Error ? err.message : err}`);
    }
    const now = Date.now();
    if (this._verificationStatusCache.size >= ON_CHAIN_STATS_CACHE_MAX_ENTRIES) {
      for (const [agentId, entry] of this._verificationStatusCache) {
        if (!liveVerdicts(entry, now)) this._verificationStatusCache.delete(agentId);
      }
    }
    for (const { agentId, services } of queries) {
      const verdicts = read.get(agentId);
      // Dated by a clock that was set back since: it cannot be told when this read expires.
      if (!verdicts || fetchedAt > now + MAX_CLOCK_AHEAD_MS) continue;
      const cached = this._verificationStatusCache.get(agentId);
      const known = mergeVerdictReads(cached, verdictRead(agentId, fetchedAt, services, verdicts.diff, verdicts.same, verdicts.agent, seq), now);
      if (known) this._verificationStatusCache.set(agentId, known);
    }
    // The cache now holds this read where it succeeded, together with what other reads found on
    // other services or later. Where it failed, what is known fails open once it is older than the
    // stale window. It may not cover all of a peer's services, but what it says about the others,
    // and the agent's own multiplier, still count.
    for (const target of targets) {
      // An identity check can have moved the peer to another agent id during the read, whose verdicts these are not.
      if (!staleAgents.has(target.agentId) || target.peer.onChainAgentId !== target.agentId) continue;
      const cached = this._verificationStatusCache.get(target.agentId);
      const known = cached && liveVerdicts(cached, now);
      if (!known) {
        clearVerificationSignals(target.peer);
        applyTrust(target.peer);
        continue;
      }
      applyVerdicts(target.peer, target.services, known);
    }
  }

  private async _enrichPeersWithTrustSignals(peers: PeerInfo[]): Promise<void> {
    const client = this._trustSignalsClient;
    if (!client || peers.length === 0) {
      return;
    }
    const resolver = this._sellerAddressResolver;
    const nowMs = Date.now();
    const peersToScore = new Set<PeerInfo>();
    const toResolve: PeerInfo[] = [];
    for (const p of peers) {
      if (typeof p.onChainStatsFetchedAt === 'number' && isRecentRead(p.onChainStatsFetchedAt, nowMs, ON_CHAIN_STATS_TTL_MS)) {
        peersToScore.add(p);
        continue;
      }
      const cached = this._freshOnChainStats(p);
      if (cached) {
        this._cacheChainRead(p.peerId, cached);
        if (applyChainRead(p, cached)) peersToScore.add(p);
        continue;
      }
      toResolve.push(p);
    }
    const stale: Array<{ peer: PeerInfo; address: string }> = [];
    // Resolving a seller contract's operator is an eth_call per peer (cached
    // by the resolver), so they run one at a time.
    for (const p of toResolve) {
      try {
        const address = resolver
          ? await resolver.resolveSellerAddress(p.peerId, p.metadata)
          : peerIdToAddress(p.peerId);
        stale.push({ peer: p, address });
      } catch {
        // Unresolvable seller address: leave the previous snapshot in place.
      }
    }
    if (stale.length === 0) {
      this._applyTrust(peers, peersToScore);
      return;
    }
    // Dated and ordered by its start: a slow read that ends late must not look newer than one made in the meantime.
    const seq = nextReadSeq();
    const fetchedAt = Date.now();
    let signals: TrustSignalsRead['signals'] = new Map();
    let unregistered: TrustSignalsRead['unregistered'] = new Set();
    let washOnly: TrustSignalsRead['washOnly'];
    try {
      ({ signals, unregistered, washOnly } = await client.readWithMisses([...new Set(stale.map((entry) => entry.address))]));
    } catch (err) {
      debugWarn(`[Node] On-chain trust signal read failed: ${err instanceof Error ? err.message : err}`);
    }
    // Dated by a clock that was set back since, a read would look new for too long.
    const validClock = fetchedAt <= Date.now() + MAX_CLOCK_AHEAD_MS;
    for (const { peer: p, address } of stale) {
      const cached = this._onChainStatsCache.get(p.peerId);
      const ofAddress = this._cachedChainRead(p);
      // An object is a trust read, null a confirmed "no agent id", undefined a failed read.
      const read = signals.get(address) ?? (unregistered.has(address) ? null : undefined);
      if (read === undefined || !validClock) {
        // The read failed (e.g. a throttled call): nothing is cached, so the
        // next pass retries it, and a previous snapshot is still shown. The same
        // goes for a read without a valid time.
        const wash = validClock ? washOnly?.get(address) : undefined;
        // A confirmed wash verdict counts at once, unless a read that started later has answered.
        if (wash && !(ofAddress && this._endedFirst(ofAddress, seq))) {
          const flagged: ChainRead = { signals: undefined, fetchedAt: 0, seq: 0, sellerContract: sellerContractOf(p), ...ofAddress, wash: { ...wash, fetchedAt, seq } };
          if (ofAddress || !cached || !this._endedFirst(cached, seq)) this._cacheChainRead(p.peerId, flagged);
          if (applyChainRead(p, flagged)) peersToScore.add(p);
          continue;
        }
        const previous = ofAddress?.signals || ofAddress?.wash ? ofAddress : this._freshOnChainStats(p);
        if (previous && applyChainRead(p, previous)) peersToScore.add(p);
        continue;
      }
      let chainRead: ChainRead = { signals: read, fetchedAt, seq, sellerContract: sellerContractOf(p) };
      if (cached && this._endedFirst(cached, seq)) {
        // A read that started later ended first. It stays in the cache, and counts for this peer too when it is of the
        // same address. If it could only confirm a wash verdict, the rest is of this read when that is the later one.
        if (ofAddress?.wash && ofAddress.seq < seq) {
          chainRead.wash = ofAddress.wash;
          this._cacheChainRead(p.peerId, chainRead);
        } else if (ofAddress) chainRead = ofAddress;
      } else this._cacheChainRead(p.peerId, chainRead);
      if (applyChainRead(p, chainRead)) peersToScore.add(p);
    }
    // Only now: a failed read above still needs its previous snapshot.
    this._pruneOnChainStatsCache(Date.now());
    this._applyTrust(peers, peersToScore);
  }

  /** What is cached of the address the peer is paid at: a changed seller contract resolves to another one. */
  private _cachedChainRead(p: PeerInfo): ChainRead | undefined {
    const cached = this._onChainStatsCache.get(p.peerId);
    return cached?.sellerContract === sellerContractOf(p) ? cached : undefined;
  }

  /** Whether `cached` has the answer of a read that started after the one with order `seq`. */
  private _endedFirst(cached: ChainRead, seq: number): boolean {
    return lastReadSeq(cached) > seq;
  }

  /** Cache a new or a used read at the end of the map: pruning drops the least recently used ones first. */
  private _cacheChainRead(peerId: PeerId, read: ChainRead): void {
    this._onChainStatsCache.delete(peerId);
    this._onChainStatsCache.set(peerId, read);
  }

  /** The peer's cached complete chain read (`signals: null` = no agent id) while it is still valid. */
  private _freshOnChainStats(p: PeerInfo): ChainRead | undefined {
    const cached = this._cachedChainRead(p);
    if (!cached) return undefined;
    const ttlMs = cached.signals ? ON_CHAIN_STATS_TTL_MS : ON_CHAIN_STATS_MISS_TTL_MS;
    return isRecentRead(cached.fetchedAt, Date.now(), ttlMs) ? cached : undefined;
  }

  private _pruneOnChainStatsCache(nowMs: number): void {
    if (this._onChainStatsCache.size < ON_CHAIN_STATS_CACHE_MAX_ENTRIES) return;
    for (const [peerId, entry] of this._onChainStatsCache) {
      if (!isRecentRead(lastReadAt(entry), nowMs, ON_CHAIN_STATS_TTL_MS)) this._onChainStatsCache.delete(peerId);
    }
    // Still full of fresh entries: drop the least recently used ones.
    for (const peerId of this._onChainStatsCache.keys()) {
      if (this._onChainStatsCache.size < ON_CHAIN_STATS_CACHE_MAX_ENTRIES) break;
      this._onChainStatsCache.delete(peerId);
    }
  }

  /** Recompute the trust score and the display-only sybil heuristic. */
  private _applyTrust(peers: PeerInfo[], peersToUpdate?: ReadonlySet<PeerInfo>): void {
    if (peers.length === 0) return;
    const ctx: SybilContext | undefined = peers.length >= 2
      ? buildSybilContext(peers)
      : undefined;
    for (const p of peers) {
      if (peersToUpdate && !peersToUpdate.has(p)) continue;
      if (ctx && typeof p.onChainChannelCount === 'number') {
        const sybil = computeOnChainSybilRisk(p, ctx);
        p.onChainSybilRisk = sybil.risk;
        p.onChainSybilFlags = sybil.flags;
      }
      applyTrust(p);
    }
  }

  /**
   * Eagerly open a connection to a peer and wire up the mux.
   * Subsequent sendRequest / sendRequestStream calls will reuse this connection.
   */
  async connectToPeer(peer: PeerInfo, buyerIdentity?: string): Promise<void> {
    const context = this._buyerContext(buyerIdentity);
    if (context) {
      await context.connect(peer);
      return;
    }
    await this._connectToPeerAndBindMuxes(peer);
  }

  private _connectToPeerAndBindMuxes(peer: PeerInfo): Promise<PeerConnection> {
    return retryOnConnectionNotOpen(async () => {
      const conn = await this._getOrCreateConnection(peer);
      this._getOrCreateMux(peer.peerId, conn);
      const negotiator = this._buyerNegotiator;
      if (negotiator) {
        this._paymentMuxes.set(peer.peerId, negotiator.getOrCreatePaymentMux(peer.peerId, conn));
      }
      return conn;
    });
  }

  /**
   * Ask a seller to close our payment channel with it right now, releasing the
   * reserved deposit without the on-chain `requestClose()` → 15-minute grace →
   * `withdraw()` round trip.
   *
   * The seller refuses while it is still serving (or still owed for) requests
   * on that channel; those refusals come back as `{ status: 'rejected', code }`
   * rather than as exceptions. Only a missing session, a peer we can't reach,
   * or an unanswered request throws.
   *
   * By default the buyer attaches its latest SpendingAuth so a seller that lost
   * the last one can still close at the full amount owed; the seller settles at
   * whichever cumulative is higher.
   */
  async requestChannelClose(
    sellerPeerId: string,
    opts: { includeAuth?: boolean; timeoutMs?: number; buyerIdentity?: string; channelId?: string } = {},
  ): Promise<CloseChannelResultPayload> {
    const { buyerIdentity, ...closeOptions } = opts;
    const context = this._buyerContext(buyerIdentity);
    const negotiator = context ? context.negotiator : this._buyerNegotiator;
    if (!negotiator) {
      throw new Error('Buyer payments are not configured on this node');
    }
    if (!this._connectionManager) {
      throw new Error('Node not started');
    }

    const peerId = sellerPeerId as PeerId;
    const conn = await this._sellerConnectionForClose(peerId, context);

    // A seller that predates this feature drops the 0x59 frame silently, so
    // without this the buyer would wait out the full 60s response timeout and
    // get a vague "did not answer". Note the capability must come from the
    // peer's discovery metadata (`_peerCapabilities`), not
    // `conn.hasRemoteCapability` — the latter is only populated for *inbound*
    // connections, so on the buyer's own outbound connection it is always
    // empty and would reject every close.
    const capabilities = this._peerCapabilities.get(peerId);
    if (capabilities && capabilities.size > 0
      && !peerSupportsCooperativeClose({ capabilities: [...capabilities] })) {
      throw new Error(
        `Seller ${sellerPeerId.slice(0, 12)}... does not support cooperative close ` +
        `(missing ${CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1}). ` +
        `Use the on-chain request-close flow instead.`,
      );
    }

    return negotiator.requestChannelClose(peerId, conn, closeOptions);
  }

  /** The paying identity's open connection to a seller, reconnecting when needed. */
  private async _sellerConnectionForClose(peerId: PeerId, context: BuyerIdentityContext | null): Promise<PeerConnection> {
    if (context) {
      const live = context.liveConnection(peerId);
      if (live) return live;
    } else {
      const live = this._connectionManager!.getConnection(peerId);
      if (live && (live.state === ConnectionState.Open || live.state === ConnectionState.Authenticated)) return live;
    }

    const peer = await this.findPeer(peerId);
    if (!peer) {
      throw new Error(
        `Seller ${peerId.slice(0, 12)}... is not connected and could not be found on the network. ` +
        `A cooperative close needs the seller online — otherwise use the on-chain request-close flow.`,
      );
    }
    if (context) return context.connect(peer);
    return this._connectToPeerAndBindMuxes(peer);
  }

  /**
   * Query session stats for a specific seller peer.
   * Combines channel store data (authoritative payment/session info) with
   * metering events when available.
   */
  getMeteringStatsByPeer(sellerPeerId: string, buyerIdentity?: string): {
    // Current session
    totalRequests: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    reservedUsdc: string | null;
    consumedUsdc: string | null;
    channelStatus: string | null;
    reservedAt: number | null;
    // Lifetime totals (across all sessions with this peer)
    lifetimeSessions: number;
    lifetimeRequests: number;
    lifetimeInputTokens: number;
    lifetimeOutputTokens: number;
    lifetimeTotalTokens: number;
    lifetimeAuthorizedUsdc: string;
    lifetimeFirstSessionAt: number | null;
    lifetimeLastSessionAt: number | null;
  } | null {
    const { address: buyerAddress, paymentManager } = this._buyerAccount(buyerIdentity);
    const channel = (buyerAddress != null)
      ? (
        this._channelStore?.getActiveChannelByPeerAndBuyer(sellerPeerId, CHANNEL_ROLE.BUYER, buyerAddress)
        ?? this._channelStore?.getLatestChannelByPeerAndBuyer(sellerPeerId, CHANNEL_ROLE.BUYER, buyerAddress)
      )
      : (
        this._channelStore?.getActiveChannelByPeer(sellerPeerId, CHANNEL_ROLE.BUYER)
        ?? this._channelStore?.getLatestChannel(sellerPeerId, CHANNEL_ROLE.BUYER)
      )
      ?? null;

    const lifetime = (buyerAddress != null)
      ? this._channelStore?.getTotalsByPeerAndBuyer(sellerPeerId, CHANNEL_ROLE.BUYER, buyerAddress)
      : this._channelStore?.getTotalsByPeer(sellerPeerId, CHANNEL_ROLE.BUYER)
      ?? null;

    const liveTotals = paymentManager?.getResponseTokenTotals(sellerPeerId);
    const inputTokens = (liveTotals != null) ? liveTotals.input
      : (channel != null) ? Number(channel.tokensDelivered || '0')
      : 0;
    const outputTokens = (liveTotals != null) ? liveTotals.output
      : (channel != null) ? Number(channel.previousConsumption || '0')
      : 0;

    return {
      totalRequests: channel?.requestCount ?? 0,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      reservedUsdc: paymentManager?.getReserveCeiling(sellerPeerId)?.toString() ?? null,
      consumedUsdc: channel?.authMax ?? null,
      channelStatus: channel?.status ?? null,
      reservedAt: channel?.reservedAt ?? null,
      lifetimeSessions: lifetime?.totalSessions ?? 0,
      lifetimeRequests: lifetime?.totalRequests ?? 0,
      lifetimeInputTokens: lifetime?.totalInputTokens ?? 0,
      lifetimeOutputTokens: lifetime?.totalOutputTokens ?? 0,
      lifetimeTotalTokens: (lifetime?.totalInputTokens ?? 0) + (lifetime?.totalOutputTokens ?? 0),
      lifetimeAuthorizedUsdc: (lifetime?.totalAuthorizedUsdc ?? 0n).toString(),
      lifetimeFirstSessionAt: lifetime?.firstSessionAt ?? null,
      lifetimeLastSessionAt: lifetime?.lastSessionAt ?? null,
    };
  }

  /**
   * Return active buyer-side channels for the current identity's EVM address.
   * Combines the persistent ChannelStore (session metadata + cumulative signed
   * amount) with the in-memory reserve ceiling tracked by BuyerPaymentManager.
   *
   * One-off channels use their own persisted confirmed reserve, never the
   * seller's session reserve. Unavailable reserves are null rather than the
   * unrelated cumulative SpendingAuth amount stored in authMax.
   */
  getActiveBuyerChannels(buyerIdentity?: string): BuyerChannelSummary[] {
    const { address: buyerAddress, paymentManager } = this._buyerAccount(buyerIdentity);
    if (!buyerAddress || !this._channelStore) return [];
    return this._channelStore.getBuyerPaymentChannelsByStatus(buyerAddress, CHANNEL_STATUS.ACTIVE)
      .map((channel) => this._buyerChannelSummary(channel, paymentManager));
  }

  /** All buyer channels (any local status), used for history views. */
  getAllBuyerChannels(buyerIdentity?: string): BuyerChannelSummary[] {
    const { address: buyerAddress, paymentManager } = this._buyerAccount(buyerIdentity);
    if (!buyerAddress || !this._channelStore) return [];
    return this._channelStore.getBuyerPaymentChannels(buyerAddress)
      .map((channel) => this._buyerChannelSummary(channel, paymentManager));
  }

  private _buyerChannelSummary(c: StoredChannel, paymentManager: BuyerPaymentManager | null): BuyerChannelSummary {
    const active = c.status === CHANNEL_STATUS.ACTIVE;
    const oneOff = c.channelKind === CHANNEL_KIND.ONE_OFF;
    // Only the session the buyer is using with this seller is live; older
    // rows the store still calls active are not, and its reserve is not theirs.
    const live = active && !oneOff && paymentManager?.getActiveSession(c.peerId)?.sessionId === c.sessionId;
    const liveReserve = !active ? null
      : oneOff ? BigInt(c.confirmedReserveAmount ?? '0')
      : live ? paymentManager?.getReserveCeiling(c.peerId)
      : null;
    return {
      channelId: c.sessionId,
      peerId: c.peerId,
      seller: c.sellerEvmAddr,
      buyer: c.buyerEvmAddr,
      reserveCeiling: liveReserve != null && liveReserve > 0n ? liveReserve.toString() : null,
      cumulativeSigned: c.authMax,
      settledAmount: c.settledAmount,
      deadline: c.deadline,
      reservedAt: c.reservedAt,
      updatedAt: c.updatedAt,
      status: c.status,
      channelKind: c.channelKind ?? CHANNEL_KIND.PAID,
      live,
      requestCount: c.requestCount,
      tokensDelivered: c.tokensDelivered,
      // Buyer rows overload previousConsumption as cumulative output tokens
      // (see getBuyerUsageTotals).
      outputTokens: c.previousConsumption,
    };
  }

  /**
   * On buyer rows in payment_channels, `tokensDelivered` stores cumulative
   * input tokens and `previousConsumption` stores cumulative output tokens —
   * columns are semantically overloaded vs seller rows. Set in
   * buyer-payment-manager.recordAndPersistTokens.
   */
  getBuyerUsageTotals(buyerIdentity?: string): BuyerUsageTotals {
    const { address: buyerAddress } = this._buyerAccount(buyerIdentity);
    if (!buyerAddress || !this._channelStore) return EMPTY_BUYER_USAGE;
    // Paid channels plus free-usage sessions — both carry real traffic and
    // the desktop usage tiles/float must reflect the sum.
    const stored = [
      ...this._channelStore.getAllChannelsByBuyer('buyer', buyerAddress),
      ...this._channelStore.getAllChannelsByBuyer('buyer', buyerAddress, CHANNEL_KIND.FREE),
    ];
    let totalRequests = 0;
    let totalInput = 0n;
    let totalOutput = 0n;
    let totalSettlements = 0;
    let activeChannels = 0;
    const sellers = new Set<string>();
    const channels: BuyerUsageChannelPoint[] = [];
    for (const c of stored) {
      totalRequests += c.requestCount;
      try { totalInput += BigInt(c.tokensDelivered || '0'); } catch { /* skip */ }
      try { totalOutput += BigInt(c.previousConsumption || '0'); } catch { /* skip */ }
      // Settlement/active-channel counters describe paid channels only —
      // free sessions never settle and can't be closed from the UI.
      if (c.channelKind !== CHANNEL_KIND.FREE) {
        if (c.status === CHANNEL_STATUS.SETTLED) totalSettlements += 1;
        if (c.status === CHANNEL_STATUS.ACTIVE) activeChannels += 1;
      }
      if (c.peerId) sellers.add(c.peerId);
      channels.push({
        reservedAt: c.reservedAt,
        updatedAt: c.updatedAt,
        requestCount: c.requestCount,
        inputTokens: c.tokensDelivered || '0',
        outputTokens: c.previousConsumption || '0',
      });
    }
    // Per-service usage (model attribution for the desktop savings tile).
    // Documented as lower bounds — requests that raced NeedAuth may lack
    // service attribution, so Σ services ≤ channel totals.
    // Typed, so a field added to the totals but not to BuyerUsageServicePoint fails to compile.
    const services = this._channelStore.getBuyerServiceUsageTotals(buyerAddress).map((s): BuyerUsageServicePoint => ({
      serviceIdHash: s.serviceId,
      amountUsdc: s.amountUsdc,
      inputTokens: s.inputTokens,
      cachedInputTokens: s.cachedInputTokens,
      outputTokens: s.outputTokens,
      outputImages: s.outputImages,
      videoGenerations: s.videoGenerations,
      videoSeconds: s.videoSeconds,
      inputCharacters: s.inputCharacters,
      requestCount: s.requestCount,
    }));
    return {
      totalRequests,
      totalInputTokens: totalInput.toString(),
      totalOutputTokens: totalOutput.toString(),
      totalSettlements,
      uniqueSellers: sellers.size,
      activeChannels,
      channels,
      services,
    };
  }

  /**
   * Bring every buyer identity's stored channels in line with the chain:
   * retire each row the chain shows settled, withdrawn, or never opened. Runs
   * on its own at buyer start, whenever the chain RPC becomes reachable, when
   * an identity is added, and every 5 minutes, unless
   * `autoReconcileBuyerChannels` is false. stop() waits for runs in flight;
   * once it has begun, this starts none.
   */
  reconcileBuyerChannels(): Promise<void> {
    if (this._stopping) return Promise.resolve();
    const run = this._reconcileBuyerChannels();
    this._buyerReconcileRuns.add(run);
    void run.then(() => this._buyerReconcileRuns.delete(run));
    return run;
  }

  private async _reconcileBuyerChannels(): Promise<void> {
    const negotiators = [this._buyerNegotiator, ...[...this._buyerIdentities.values()].map((context) => context.negotiator)];
    for (const negotiator of negotiators) {
      if (!negotiator) continue;
      try {
        const { retired, unchecked, readError } = await negotiator.reconcileChannelsWithChain();
        if (retired.length > 0 || unchecked > 0) {
          debugLog(`[Node] Buyer channels reconciled with the chain: retired=${retired.length} unchecked=${unchecked}${readError ? ` (${readError})` : ''}`);
        }
      } catch (err) {
        debugWarn(`[Node] Buyer channel reconcile failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  async sendRequest(
    peer: PeerInfo,
    req: SerializedHttpRequest,
    options?: NodeRequestOptions,
  ): Promise<SerializedHttpResponse> {
    return this._dispatchBuyerRequest(peer, req, undefined, options);
  }

  async sendRequestStream(
    peer: PeerInfo,
    req: SerializedHttpRequest,
    callbacks: RequestStreamCallbacks,
    options?: NodeRequestOptions,
  ): Promise<SerializedHttpResponse> {
    return this._dispatchBuyerRequest(peer, req, callbacks, options);
  }

  private _dispatchBuyerRequest(
    peer: PeerInfo,
    req: SerializedHttpRequest,
    callbacks: RequestStreamCallbacks | undefined,
    options: NodeRequestOptions | undefined,
  ): Promise<SerializedHttpResponse> {
    if (!this._buyerHandler) throw buyerFault("Node not started or not in buyer mode", "node-not-started");
    const { buyerIdentity, ...executionOptions } = options ?? {};
    const context = this._buyerContext(buyerIdentity);
    if (context) {
      return context.sendRequest(peer, req, callbacks, executionOptions);
    }
    const handler = this._buyerHandler;
    return retryOnConnectionNotOpen(() => handler.sendRequest(peer, req, callbacks, executionOptions));
  }

  /** Buyer payment settings shared by every identity; null when payments are off. */
  private _buyerPaymentConfig(paymentsDir: string): BuyerPaymentConfig | null {
    const payments = this._config.payments;
    if (!payments?.enabled || !payments.rpcUrl || !payments.depositsAddress || !payments.channelsAddress || !payments.usdcAddress) {
      return null;
    }
    return {
      rpcUrl: payments.rpcUrl,
      ...(payments.fallbackRpcUrls ? { fallbackRpcUrls: payments.fallbackRpcUrls } : {}),
      depositsContractAddress: payments.depositsAddress,
      channelsContractAddress: payments.channelsAddress,
      usdcAddress: payments.usdcAddress,
      identityRegistryAddress: payments.identityRegistryAddress ?? '',
      chainId: payments.chainId ?? 8453,
      defaultAuthDurationSecs: payments.defaultAuthDurationSecs ?? 900, // 15 min — seller must call reserve() promptly
      maxPerRequestUsdc: BigInt(payments.maxPerRequestUsdc ?? "500000"),  // $0.50 default — covers most LLM requests
      maxReserveAmountUsdc: BigInt(payments.maxReserveAmountUsdc ?? "1000000"),  // $1.00 default per session (matches FIRST_SIGN_CAP)
      maxVideoRequestUsdc: BigInt(payments.maxVideoRequestUsdc ?? "5000000"),  // $5.00 default per video
      disableMetadataV2Services: payments.disableMetadataV2Services ?? false,
      dataDir: paymentsDir,
    };
  }

  /**
   * A colony pool contract holds what a channel settled without a worker
   * attribution; its operators can pay buyer-signed tails from it until a
   * release gives the rest to the remainder recipient, which anyone may send
   * once a claim window after the channel ended has passed. Here, for each channel this
   * seller stopped tracking, the buyer's latest auth (the one this seller's
   * worker admission accepted) pays its worker tail from that hold, sent from
   * this node's operator key, if the settlement did not, and the rest is released once the window passed,
   * under the Channels contract the channel was on: the pool keeps holdings
   * per Channels contract, and the registry may point at another by now.
   * Returns when to look again while the window is open. A failure rejects,
   * so the payment manager keeps the channel's notice and calls this again; a
   * release already made reads as nothing held. The hold is read in `pool`,
   * the one the channel ended with (_endedColonyPool, stored with its
   * notice): a node restarted with another seller contract, or with no colony
   * pool at all, still settles the old one's.
   */
  private async _releaseColonyPoolHeld(channelId: string, channelsAddress: string, latestAuth: EndedChannelAuth | null, pool: string | null): Promise<number | void> {
    if (!pool) return;
    const payments = this._config.payments;
    // Tried again later, not dropped: the pool still holds what the channel settled.
    if (!payments?.rpcUrl || !this._identity) throw new Error(`No chain access to settle what colony pool ${pool} holds`);
    let client = this._colonyPoolClients.get(pool.toLowerCase());
    if (!client) {
      client = new ColonyPoolClient({
        rpcUrl: payments.rpcUrl,
        ...(payments.fallbackRpcUrls ? { fallbackRpcUrls: payments.fallbackRpcUrls } : {}),
        contractAddress: pool,
        ...(payments.chainId ? { evmChainId: payments.chainId } : {}),
      });
      this._colonyPoolClients.set(pool.toLowerCase(), client);
    }
    const callAgainAt = await settleEndedChannelHeld(client, this._identity.wallet, channelsAddress, channelId, latestAuth, (line) => debugLog(`[Node] ${line}`));
    return callAgainAt ?? undefined;
  }

  /** The colony pool holding what `channel` settled, as it ends (endedColonyPool); null for none. */
  private _endedColonyPool(channel: StoredChannel): string | null {
    if (!this._identity) return null;
    return endedColonyPool(
      channel.sellerEvmAddr,
      {
        servesColony: this._providers.some((provider) => provider.peerCapabilities?.includes(WORKER_E2E_CAPABILITY)),
        channelWorkers: this._channelStore?.getChannelWorkers(channel.sessionId).length ?? 0,
      },
      this._config.sellerContract?.sellerContract,
      this._identity.wallet.address,
    );
  }

  /** Colony pool trust policy, the same for every buyer identity. */
  private _workerPolicy(): NodeWorkerE2EClientOptions {
    return {
      requireAppleVerifiedBoundMacs: this._config.requireAppleVerifiedBoundMacs === true,
      ...(this._config.colonyPoolRecipients !== undefined ? { recipients: this._config.colonyPoolRecipients } : {}),
      ...(this._config.colonyPoolReassign === true ? { reassign: true } : {}),
      ...(this._config.colonyPoolAllowedWorkers ? { allowedWorkers: this._config.colonyPoolAllowedWorkers } : {}),
      ...(this._config.colonyPoolAllowedTeamIds ? { allowedTeamIds: this._config.colonyPoolAllowedTeamIds } : {}),
    };
  }

  /**
   * Let this buyer node also pay as another wallet. The identity reuses the
   * node's discovery, routing and chain clients; sellers see it as its own
   * buyer with its own connections, channels and deposits. Select it per
   * request with `buyerIdentity`.
   */
  async addBuyerIdentity(name: string, identity: Identity): Promise<BuyerIdentitySummary> {
    if (!this._started || !this._buyerHandler || !this._identity) {
      throw new Error("Buyer identities can only be added to a started buyer node");
    }
    if (!isValidBuyerIdentityName(name) || name === DEFAULT_BUYER_IDENTITY) {
      throw new Error(`Invalid buyer identity name "${name}"`);
    }
    if (this._buyerIdentities.has(name)) {
      throw new Error(`Buyer identity "${name}" is already loaded`);
    }
    const address = identity.wallet.address.toLowerCase();
    if (this.buyerIdentities().some((entry) => entry.address.toLowerCase() === address)) {
      throw new Error(`Wallet ${identity.wallet.address} is already loaded as another buyer identity`);
    }

    const payments = this._config.payments;
    const dataDir = this._config.dataDir ?? join(homedir(), ".antseed");
    const context = await BuyerIdentityContext.create({
      name,
      identity,
      paymentConfig: this._buyerPaymentConfig(join(dataDir, "payments")),
      freeUsage: this._freeUsageClient && payments?.freeUsageAddress
        ? {
          chainId: payments.chainId ?? 8453,
          freeUsageContractAddress: payments.freeUsageAddress,
          defaultAuthDurationSecs: payments.defaultAuthDurationSecs ?? 3600,
          disableMetadataV2Services: payments.disableMetadataV2Services ?? false,
        }
        : null,
      requestHandler: {
        requestTimeoutMs: this._config.requestTimeoutMs,
        maxStreamBufferBytes: this._config.maxStreamBufferBytes,
        maxStreamDurationMs: this._config.maxStreamDurationMs,
        maxVideoDownloadBytes: this._config.maxVideoDownloadBytes,
      },
      maxUploadBodyBytes: this._config.maxUploadBodyBytes,
      requireSecureTransport: this._config.requireSecureTransport,
      allowPrivateAddresses: this._allowsPrivateAddresses(),
      workerPolicy: this._workerPolicy(),
      freeTierDelegationsHeader: () => this._freeTierDelegationsHeader(identity.wallet.address),
      shared: {
        channelStore: this._channelStore,
        depositsClient: this._depositsClient,
        channelsClient: this._channelsClient,
        sellerAddressResolver: this._sellerAddressResolver,
        verificationStorage: this._responseAuthSink,
        verificationSampler: this._verificationSampler,
        peerCapabilities: this._peerCapabilities,
        isChainReachable: () => this._rpcHealth?.reachable ?? true,
        onChainReadFailure: () => this._rpcHealth?.reportFailure(),
      },
      emit: (event, payload) => { this.emit(event, payload); },
    });
    this._buyerIdentities.set(name, context);
    if (this._config.autoReconcileBuyerChannels !== false) void this.reconcileBuyerChannels();
    debugLog(`[Node] Buyer identity "${name}" loaded (wallet=${identity.wallet.address.slice(0, 10)}...)`);
    return { name, address: identity.wallet.address };
  }

  /** Close an identity's connections, letting sellers settle what they already served. */
  async removeBuyerIdentity(name: string): Promise<void> {
    const context = this._buyerIdentities.get(name);
    if (!context) return;
    this._buyerIdentities.delete(name);
    await context.stop();
  }

  hasBuyerIdentity(name: string): boolean {
    return name === DEFAULT_BUYER_IDENTITY ? this._identity !== null : this._buyerIdentities.has(name);
  }

  /** Every identity this node can pay as, the default one first. */
  buyerIdentities(): BuyerIdentitySummary[] {
    const identities: BuyerIdentitySummary[] = [];
    if (this._identity) identities.push({ name: DEFAULT_BUYER_IDENTITY, address: this._identity.wallet.address });
    for (const context of this._buyerIdentities.values()) {
      identities.push({ name: context.name, address: context.address });
    }
    return identities;
  }

  private _buyerContext(name: string | undefined): BuyerIdentityContext | null {
    if (name === undefined || name === DEFAULT_BUYER_IDENTITY) return null;
    const context = this._buyerIdentities.get(name);
    if (!context) throw buyerFault(`Unknown buyer identity "${name}"`, "invalid-request");
    return context;
  }

  /** Wallet address and payment manager behind an identity name. */
  private _buyerAccount(name: string | undefined): { address: string | null; paymentManager: BuyerPaymentManager | null } {
    const context = this._buyerContext(name);
    if (context) return { address: context.address, paymentManager: context.paymentManager };
    return { address: this._identity?.wallet.address ?? null, paymentManager: this._buyerPaymentManager };
  }

  private _createDHTConfig(port: number, bootstrapNodes: Array<{ host: string; port: number }>): DHTNodeConfig {
    return {
      peerId: this._identity!.peerId,
      port,
      bootstrapNodes,
      reannounceIntervalMs: DEFAULT_DHT_CONFIG.reannounceIntervalMs,
      operationTimeoutMs: this._config.dhtOperationTimeoutMs ?? DEFAULT_DHT_CONFIG.operationTimeoutMs,
      allowPrivateIPs: this._config.allowPrivateIPs,
      ...(this._config.bindHost ? { bindHost: this._config.bindHost } : {}),
      // An isolated network (noOfficialBootstrap) uses only its own bootstrap list.
      ...(this._config.noOfficialBootstrap ? {} : {
        knownNodesFile: join(this._config.dataDir ?? join(homedir(), ".antseed"), "dht-nodes.json"),
        fallbackBootstrapNodes: toBootstrapConfig(PUBLIC_FALLBACK_BOOTSTRAP_NODES),
      }),
    };
  }

  private _wireConnection(conn: PeerConnection, peerId: PeerId): void {
    const decoder = new FrameDecoder();
    conn.on("message", (data: Uint8Array) => {
      let frames: ReturnType<typeof decoder.feed>;
      try {
        frames = decoder.feed(data);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        debugWarn(`[Node] Failed to decode frame from ${peerId.slice(0, 12)}...: ${message}`);
        conn.fail(err instanceof Error ? err : new Error(message));
        return;
      }
      const proxyMux = muxMatchesConnection(this._muxConnections, this._muxes.get(peerId), conn);
      const paymentMux = paymentMuxOwnedByConnection(this._paymentMuxes.get(peerId), conn);
      const verificationMux = muxMatchesConnection(this._muxConnections, this._verificationMuxes.get(peerId), conn);
      const sweepMux = muxMatchesConnection(this._muxConnections, this._sweepMuxes.get(peerId), conn);
      for (const frame of frames) {
        // Keepalive: respond to Ping, dispatch Pong to manager
        if (frame.type === MessageType.Ping) {
          if (conn.state === ConnectionState.Open || conn.state === ConnectionState.Authenticated) {
            // A socket can stop being writable before the state changes; a throw here would escape its data listener.
            conn.trySend(encodeFrame({
              type: MessageType.Pong,
              messageId: frame.messageId,
              payload: buildPongPayload(frame.payload),
            }));
          }
          continue;
        }
        if (frame.type === MessageType.Pong) {
          this._keepalives.get(peerId)?.handlePong(frame.payload);
          continue;
        }
        this._inboundIdle?.touch(peerId);
        if (paymentMux && PaymentMux.isPaymentMessage(frame.type)) {
          paymentMux.handleFrame(frame).catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            debugWarn(`[Node] Failed to handle payment frame from ${peerId.slice(0, 12)}...: ${message}`);
            // A SpendingAuth too large to decode will be resent the same way on
            // every catch-up, wedging the channel; rotate it instead.
            if (frame.type === MessageType.SpendingAuth && /payload too large/i.test(message)) {
              this._sellerPaymentManager?.blockChannelForBuyer(peerId, message);
            }
          });
        } else if (verificationMux && VerificationMux.isVerificationMessage(frame.type)) {
          verificationMux.handleFrame(frame).catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            debugWarn(`[Node] Failed to handle verification frame from ${peerId.slice(0, 12)}...: ${message}`);
          });
        } else if (sweepMux && SweepMux.isSweepMessage(frame.type)) {
          sweepMux.handleFrame(frame).catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            debugWarn(`[Node] Failed to handle sweep frame from ${peerId.slice(0, 12)}...: ${message}`);
          });
        } else if (proxyMux) {
          // A request stays in flight until its response is sent, however long the provider takes.
          const finished = this._inboundIdle?.begin(peerId);
          proxyMux.handleFrame(frame).catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            debugWarn(`[Node] Failed to handle frame from ${peerId.slice(0, 12)}...: ${message}`);
            conn.fail(err instanceof Error ? err : new Error(message));
          }).finally(() => finished?.());
        }
      }
    });

    this._decoders.set(peerId, decoder);

    conn.on("stateChange", (state: ConnectionState) => {
      if (state === ConnectionState.Closed || state === ConnectionState.Failed) {
        this._inboundIdle?.untrack(peerId, conn);
        const isCurrentSession = this._decoders.get(peerId) === decoder;
        // Evict only muxes bound to this closing connection so a live replacement mux is never removed.
        const proxyMux = this._muxes.get(peerId);
        if (muxOwnedByClosingConnection(this._muxConnections, proxyMux, conn, isCurrentSession)) {
          proxyMux!.abortPendingUploads();
          this._muxes.delete(peerId);
        }
        if (paymentMuxOwnedByConnection(this._paymentMuxes.get(peerId), conn)) {
          this._paymentMuxes.delete(peerId);
        }
        const verificationMux = this._verificationMuxes.get(peerId);
        if (muxOwnedByClosingConnection(this._muxConnections, verificationMux, conn, isCurrentSession)) {
          verificationMux!.close();
          this._verificationMuxes.delete(peerId);
        }
        const sweepMux = this._sweepMuxes.get(peerId);
        if (muxOwnedByClosingConnection(this._muxConnections, sweepMux, conn, isCurrentSession)) {
          this._sweepMuxes.delete(peerId);
        }
        // Guard against stale close events: if a reconnect arrived before this
        // connection finished closing, a new decoder will have been registered.
        // Wiping the maps would evict the live session, so bail out early.
        if (!isCurrentSession) return;
        // Stop keepalive for this peer
        this._keepalives.get(peerId)?.stop();
        this._keepalives.delete(peerId);
        // Other buyer identities share this map; keep it while one is still connected.
        if (![...this._buyerIdentities.values()].some((context) => context.liveConnection(peerId))) {
          this._peerCapabilities.delete(peerId);
        }
        this._decoders.delete(peerId);
        // Clean up buyer-side payment state on disconnect
        this._buyerNegotiator?.onPeerDisconnect(peerId);
        this._buyerFreeUsageManager?.onPeerDisconnect(peerId);
        this._sellerFreeUsageManager?.onPeerDisconnect(peerId);
        // Handle buyer disconnect (seller side)
        if (this._sellerPaymentManager) {
          this._sellerPaymentManager.onBuyerDisconnect(peerId);
        }
        if (this._sessionTracker) {
          void this._sessionTracker.finalizeSession(peerId, "disconnect");
        }
      }
    });

    // Start keepalive pings on outbound (buyer-initiated) connections to
    // detect dead peers proactively instead of waiting for a request to fail.
    if (conn.isInitiator) {
      const keepalive = new KeepaliveManager({
        sendPing: (payload: Uint8Array) => {
          if (conn.state === ConnectionState.Open || conn.state === ConnectionState.Authenticated) {
            conn.trySend(encodeFrame({
              type: MessageType.Ping,
              messageId: 0,
              payload,
            }));
          }
        },
        receivedBytes: () => conn.receivedBytes,
        onDead: () => {
          if (conn.state !== ConnectionState.Open && conn.state !== ConnectionState.Authenticated) return;
          debugWarn(`[Node] Keepalive timeout for ${peerId.slice(0, 12)}...`);
          conn.fail(new Error("Keepalive timeout"));
        },
      });
      this._keepalives.get(peerId)?.stop();
      this._keepalives.set(peerId, keepalive);
      keepalive.start();
    }
  }

  private _settleIdleSession(spm: SellerPaymentManager, info: { buyerPeerId: string; reason: string }): void {
    if (info.reason === "idle-settle") {
      debugLog(`[Node] Idle settle for buyer ${info.buyerPeerId.slice(0, 12)}... — settling channel (keeping open)`);
      void spm.settleSession(info.buyerPeerId, { settleOnly: true });
    } else if (info.reason === "idle-timeout") {
      debugLog(`[Node] Idle timeout for buyer ${info.buyerPeerId.slice(0, 12)}... — closing channel`);
      void spm.settleSession(info.buyerPeerId, { cleanupOnFailure: true, onlyIfIdle: true });
    }
  }

  private async _startSeller(bootstrapNodes: Array<{ host: string; port: number }>): Promise<void> {
    const identity = this._identity!;
    const dhtPort = this._config.dhtPort ?? 6881;
    const signalingPort = this._config.signalingPort ?? 6882;
    debugLog(`[Node] Starting seller — DHT port=${dhtPort}, signaling port=${signalingPort}`);
    assertSingleRoutingService(this._providers);
    assertSameNameUpstreamsAgree(this._providers);

    const dataDir = this._config.dataDir ?? join(homedir(), ".antseed");
    try {
      this._metering = new MeteringStorage(join(dataDir, "metering.db"));
      debugLog("[Node] Metering storage initialized");
    } catch (err) {
      debugWarn(`[Node] Metering storage unavailable: ${err instanceof Error ? err.message : err}`);
    }
    try {
      this._resourceOwnership = new ResourceOwnershipStore(join(dataDir, "metering.db"));
    } catch (err) {
      debugWarn(`[Node] Resource ownership storage unavailable; video services will be refused: ${err instanceof Error ? err.message : err}`);
    }

    if (this._metering) {
      this._receiptGenerator = new ReceiptGenerator({
        peerId: identity.peerId,
        sign: (message: string) => signUtf8(identity.wallet, message),
      });
    }

    // Initialize seller session tracker
    this._sessionTracker = new SellerSessionTracker(
      identity,
      this._metering,
      this._receiptGenerator,
      { settlementIdleMs: this._config.payments?.settlementIdleMs, closeIdleMs: this._config.payments?.closeIdleMs },
      {
        onSessionUpdated: (snapshot) => this.emit("session:updated", snapshot),
        onSessionFinalized: (info) => this.emit("session:finalized", info),
      },
    );

    this._sellerFreeTierLimiter = this._config.freeTier
      ? new SellerFreeTierLimiter(this._config.freeTier, this._metering)
      : null;
    const offered = this._offeredServicesByPrice();
    this._sellerFreeTierLimiter?.setPaidServices(offered.paid);
    this._sellerFreeTierLimiter?.setFreeServices(offered.free);
    await this._initializePayments(dataDir);
    this._warnIfFreeUsageMeteringUnavailable();
    this._initializeFreeTierStakeResolver(identity);

    // Wire idle session events to on-chain settlement
    if (this._sellerPaymentManager) {
      const spm = this._sellerPaymentManager;
      this._settleOnIdle = (info: { buyerPeerId: string; reason: string }) => this._settleIdleSession(spm, info);
      this.on("session:finalized", this._settleOnIdle);
    }

    // Start DHT
    this._dht = new DHTNode(this._createDHTConfig(dhtPort, bootstrapNodes));
    await this._dht.start();

    // Create ConnectionManager and start listening
    this._connectionManager = await ConnectionManager.init(undefined, {
      requireSecureTransport: this._config.requireSecureTransport,
      allowPrivateAddresses: this._allowsPrivateAddresses(),
      ...(this._config.acceptInboundAddress ? { acceptInboundAddress: this._config.acceptInboundAddress } : {}),
      ...(this._config.maxInboundConnections !== undefined ? { maxInboundConnections: this._config.maxInboundConnections } : {}),
      ...(this._config.maxInboundConnectionsPerIp !== undefined ? { maxInboundConnectionsPerIp: this._config.maxInboundConnectionsPerIp } : {}),
      ...(this._config.metadataRequestsPerIpPerMinute !== undefined ? { metadataRequestsPerIpPerMinute: this._config.metadataRequestsPerIpPerMinute } : {}),
    });
    const inboundIdleTimeoutMs = this._config.inboundIdleTimeoutMs ?? DEFAULT_INBOUND_IDLE_TIMEOUT_MS;
    if (inboundIdleTimeoutMs > 0) {
      this._inboundIdle = new InboundIdleTracker({
        idleTimeoutMs: inboundIdleTimeoutMs,
        sessionHoldMs: (buyerPeerId) => {
          if (this._channelStore?.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER)) return Infinity;
          return this._sellerFreeUsageManager?.hasSession(buyerPeerId) ? FREE_SESSION_IDLE_TIMEOUT_MS : 0;
        },
      });
      this._inboundIdleSweep = setInterval(() => {
        const closed = this._inboundIdle?.sweep() ?? [];
        if (closed.length > 0) debugLog(`[Node] Closed ${closed.length} idle buyer connection(s) with no paid channel open`);
      }, Math.min(60_000, inboundIdleTimeoutMs));
      this._inboundIdleSweep.unref?.();
    }
    this._connectionManager.setLocalIdentity(identity);
    this._connectionManager.on("error", (err: Error) => {
      debugWarn(`[ConnectionManager] ${err.message}`);
    });
    await this._connectionManager.startListening({
      peerId: identity.peerId,
      port: signalingPort,
      host: this._config.bindHost ?? "0.0.0.0",
    });

    // Resolve actual bound port (important when port 0 is used for OS-assigned)
    const actualSignalingPort = this._connectionManager.getListeningPort() ?? signalingPort;
    const actualDhtPort = this._dht.getPort();

    // NAT traversal: automatically map ports via UPnP/NAT-PMP
    if (this._config.natTraversal !== false) {
      this._nat = new NatTraversal();
      const natResult = await this._nat.mapPorts([
        { port: actualSignalingPort, protocol: "TCP" },
        { port: actualDhtPort, protocol: "UDP" },
      ]);

      if (natResult.success) {
        this.emit("nat:mapped", natResult);
      } else {
        debugWarn("[NAT] UPnP/NAT-PMP mapping failed — seller may not be reachable from the internet");
        debugWarn("[NAT] Ensure port forwarding is configured manually, or peers on the same LAN can still connect");
        this.emit("nat:failed");
      }
    }

    // Set up announcer for providers
    if (this._providers.length > 0) {
      // One set: providers (two colony pools, say) can contribute the same
      // capability, and metadata with a duplicate fails validation.
      const builtin = builtinPeerCapabilities(this._depositRelayer !== null);
      const announcedName = (providerName: string): string =>
        announcedProviderName(identity.privateKey, providerName, this._config.announceProviderIds === true);
      const baseCapabilities = uniqueCapabilities([
        ...(this._connectionManager.supportsWebRtc ? [CONNECTION_CAPABILITY_WEBRTC_V1] : []),
        ...(this._config.capabilities ?? []),
        ...this._providers.flatMap((provider) => providerPeerCapabilities(provider, announcedName(provider.name))),
      ], builtin);
      const usedCapabilities = builtin.length + baseCapabilities.length;
      const extraCapabilities = uniqueCapabilities([...baseCapabilities, ...this._freeTierCapabilities(usedCapabilities)], builtin);
      const announcerConfig: AnnouncerConfig = {
        identity,
        dht: this._dht,
        providers: this._providers.map((p) => {
          // With provider IDs, buyers get the protocols they used to infer from the provider's name.
          const serviceApiProtocols = this._config.announceProviderIds
            ? withDefaultServiceApiProtocols(p)
            : p.serviceApiProtocols;
          const isColonyPool = p.peerCapabilities?.includes(WORKER_E2E_CAPABILITY) === true;
          return {
          provider: announcedName(p.name),
          services: p.services,
          ...(p.serviceCategories ? { serviceCategories: { ...p.serviceCategories } } : {}),
          ...(serviceApiProtocols ? { serviceApiProtocols: { ...serviceApiProtocols } } : {}),
          ...(p.serviceUnitBillingModels ? { serviceUnitBillingModels: { ...p.serviceUnitBillingModels } } : {}),
          ...(p.serviceCapabilities ? { serviceCapabilities: { ...p.serviceCapabilities } } : {}),
          // Read live: the model health checker updates it between refreshes.
          serviceHealth: () => announcedServiceHealth(p),
          servicePerformance: () => this._servicePerformance.snapshot(p.name, p.services),
          maxConcurrency: p.maxConcurrency,
          // A colony pool offers only the services its connected workers serve: with none it
          // leaves the snapshot, since its configured protocols alone would still read as offers.
          isAvailable: () => this._advertisingPausedReason === null && !(isColonyPool && p.services.length === 0),
          pricing: {
            // Announce every default price, the cached-input one included: a default the seller bills by but does not
            // announce is a cost buyers cannot see. A cached-input price of 0 is signed as free from metadata v20 on.
            defaults: { ...p.pricing.defaults },
            ...(p.pricing.services ? { services: { ...p.pricing.services } } : {}),
          },
          };
        }),
        ...(this._config.displayName ? { displayName: this._config.displayName } : {}),
        ...(this._config.publicAddress ? { publicAddress: this._config.publicAddress } : {}),
        ...(this._config.verifications ? { verifications: this._config.verifications } : {}),
        ...(extraCapabilities.length > 0 ? { capabilities: extraCapabilities } : {}),
        region: "unknown",
        pricing: new Map(
          this._providers.map((p) => [
            announcedName(p.name),
            {
              defaults: { ...p.pricing.defaults },
              ...(p.pricing.services ? { services: { ...p.pricing.services } } : {}),
            },
          ]),
        ),
        reannounceIntervalMs: DEFAULT_DHT_CONFIG.reannounceIntervalMs,
        // Keep the listening endpoint discoverable when publicAddress names another host.
        signalingPort: actualSignalingPort,
        publicSignalingPort: parsePublicAddress(this._config.publicAddress ?? "")?.port,
        ...(this._channelsClient ? { channelsClient: this._channelsClient } : {}),
        ...(this._stakingClient ? { stakingClient: this._stakingClient, paymentsEnabled: true } : {}),
        ...(this._config.sellerContract ? { sellerContract: this._config.sellerContract } : {}),
        ...(this._depositRelayer ? { relaysSweeps: true } : {}),
      };
      this._announcer = new PeerAnnouncer(announcerConfig);
      this._announcer.startPeriodicAnnounce();
      for (const provider of this._providers) {
        provider.setServicesChangedListener?.(() => {
          void this.refreshSellerMetadata().catch((err) => debugWarn(`[Node] Metadata refresh after ${provider.name} services changed failed: ${err instanceof Error ? err.message : err}`));
        });
      }

      // Serve metadata on the signaling port (HTTP requests are auto-detected)
      this._connectionManager!.setMetadataProvider(
        (requestedVersion) => this._announcer?.getMetadataForVersion(requestedVersion) ?? null,
      );
    }

    const sellerFreeTierLimiter = this._sellerFreeTierLimiter;
    if (sellerFreeTierLimiter) {
      debugLog(`[Node] Seller free tier enabled: ${sellerFreeTierLimiter.describe()}`);
      if (!this._metering) {
        debugWarn('[Node] Seller free-tier limits are using in-memory accounting because metering storage is unavailable; counters reset on restart.');
      }
    }
    const sellerBuyerLimiter = this._config.buyerLimits
      ? new SellerBuyerLimiter(this._config.buyerLimits, (buyerPeerId) => this._channelStore?.getFirstChannelCreatedAt(buyerPeerId, CHANNEL_ROLE.SELLER) ?? null)
      : null;
    if (sellerBuyerLimiter) debugLog(`[Node] Seller buyer limits enabled: ${sellerBuyerLimiter.describe()}`);

    // Create seller request handler
    this._sellerHandler = new SellerRequestHandler({
      identity,
      providers: this._providers,
      provers: this._provers,
      sellerPaymentManager: this._sellerPaymentManager,
      sellerFreeUsageManager: this._sellerFreeUsageManager,
      sellerFreeTierLimiter,
      sellerBuyerLimiter,
      sessionTracker: this._sessionTracker,
      channelsClient: this._channelsClient,
      announcer: this._announcer,
      ...(this._config.announceProviderIds ? { announceProviderIds: true } : {}),
      maxUploadBodyBytes: this._config.maxUploadBodyBytes,
      maxInFlightRequestBytes: this._config.maxInFlightRequestBytes,
      resourceOwnershipStore: this._resourceOwnership,
      isBuyerBlocked: (buyerPeerId) => this._blockedBuyers.has(normalizePeerId(buyerPeerId)) || (this._flaggedBuyers?.has(buyerPeerId) ?? false),
      servicePerformance: this._servicePerformance,
      ...(this._config.payments?.reserveEstimateOverdraftUsdc != null
        ? { reserveEstimateOverdraftUsdc: BigInt(this._config.payments.reserveEstimateOverdraftUsdc) }
        : {}),
      emit: (event, ...args) => this.emit(event, ...args),
    });

    // Listen for incoming connections
    this._connectionManager.on("connection", (conn: PeerConnection) => {
      this._handleIncomingConnection(conn);
    });

    debugLog(`[Node] Seller ready — announcing ${this._providers.length} provider(s)`);
  }

  private async _startBuyer(bootstrapNodes: Array<{ host: string; port: number }>): Promise<void> {
    const identity = this._identity!;
    const dhtPort = this._config.dhtPort ?? 0;
    debugLog(`[Node] Starting buyer — DHT port=${dhtPort}`);

    const dataDir = this._config.dataDir ?? join(homedir(), ".antseed");
    this._initializeVerificationStorage(dataDir);
    await this._initializePayments(dataDir);

    // Start DHT with ephemeral port
    this._dht = new DHTNode(this._createDHTConfig(dhtPort, bootstrapNodes));
    await this._dht.start();

    // Create ConnectionManager for outbound connections
    this._connectionManager = await ConnectionManager.init(undefined, {
      requireSecureTransport: this._config.requireSecureTransport,
      allowPrivateAddresses: this._allowsPrivateAddresses(),
    });
    this._connectionManager.setLocalIdentity(identity);
    this._connectionManager.on("error", (err: Error) => {
      debugWarn(`[ConnectionManager] ${err.message}`);
    });

    // Create PeerLookup with HttpMetadataResolver
    const metadataResolver = new HttpMetadataResolver({
      timeoutMs: this._config.metadataFetchTimeoutMs ?? 1500,
      maxConcurrent: 24,
      allowPrivateAddresses: this._allowsPrivateAddresses(),
    });
    const lookupConfig: LookupConfig = {
      dht: this._dht,
      metadataResolver,
      requireValidSignature: DEFAULT_LOOKUP_CONFIG.requireValidSignature,
      allowStaleMetadata: DEFAULT_LOOKUP_CONFIG.allowStaleMetadata,
      maxAnnouncementAgeMs: DEFAULT_LOOKUP_CONFIG.maxAnnouncementAgeMs,
      maxClientServerClockSkewMs: DEFAULT_LOOKUP_CONFIG.maxClientServerClockSkewMs,
      maxResults: DEFAULT_LOOKUP_CONFIG.maxResults,
      maxFindAllDhtDurationMs: DEFAULT_LOOKUP_CONFIG.maxFindAllDhtDurationMs,
    };
    this._peerLookup = new PeerLookup(lookupConfig);

    // Initialize buyer-side payment manager if payments config is provided
    const payments = this._config.payments;
    if (payments?.enabled && payments.rpcUrl && payments.depositsAddress && payments.channelsAddress && payments.usdcAddress) {
      const paymentsDir = join(dataDir, "payments");
      // Create shared ChannelStore for both buyer and seller payment managers
      if (!this._channelStore) {
        try {
          this._channelStore = new ChannelStore(paymentsDir);
          debugLog("[Node] ChannelStore initialized (buyer)");
        } catch (err) {
          debugWarn(`[Node] ChannelStore unavailable: ${err instanceof Error ? err.message : err}`);
        }
      }
      if (this._channelStore) {
        const buyerPaymentConfig = this._buyerPaymentConfig(paymentsDir)!;
        this._buyerPaymentManager = new BuyerPaymentManager(identity, buyerPaymentConfig, this._channelStore, this._sellerAddressResolver ?? undefined);
        // Re-emit per-request spend so callers can attribute it to whatever
        // issued the request — the node only knows the seller and requestId.
        this._buyerPaymentManager.setSpendListener((event) => this.emit('payment:spend', { ...event, buyerIdentity: DEFAULT_BUYER_IDENTITY }));
        debugLog(`[Node] Buyer payment manager initialized (wallet=${identity.wallet.address.slice(0, 10)}... chainId=${buyerPaymentConfig.chainId} deposits=${buyerPaymentConfig.depositsContractAddress.slice(0, 10)}...)`);

        // Create negotiator that wraps the BPM with 402 handling and per-request auth
        this._buyerNegotiator = new BuyerPaymentNegotiator(
          identity,
          this._buyerPaymentManager,
          this._depositsClient,
          this._channelsClient,
          this._channelStore,
          {
            isChainReachable: () => this._rpcHealth?.reachable ?? true,
            onChainReadFailure: () => this._rpcHealth?.reportFailure(),
          },
          this,
          this._sellerAddressResolver ?? undefined,
          this._buyerFreeUsageManager,
        );
        debugLog(`[Node] Buyer payment negotiator initialized`);
      }
    }

    // Create buyer request handler
    this._buyerHandler = new BuyerRequestHandler(
      {
        requestTimeoutMs: this._config.requestTimeoutMs,
        maxStreamBufferBytes: this._config.maxStreamBufferBytes,
        maxStreamDurationMs: this._config.maxStreamDurationMs,
        maxVideoDownloadBytes: this._config.maxVideoDownloadBytes,
      },
      {
        localPeerId: identity.peerId,
        negotiator: this._buyerNegotiator,
        freeUsageManager: this._buyerFreeUsageManager,
        verificationStorage: this._responseAuthSink,
        verificationSampler: this._verificationSampler,
        getConnection: (peer) => this._getOrCreateConnection(peer as PeerInfo),
        getMux: (peerId, conn) => this._getOrCreateMux(peerId, conn as PeerConnection),
        getVerificationMux: (peerId, conn) => this._getOrCreateVerificationMux(peerId, conn as PeerConnection),
        registerPaymentMux: (peerId, pmux) => this._paymentMuxes.set(peerId, pmux),
        freeTierDelegationsHeader: () => this._freeTierDelegationsHeader(identity.wallet.address),
        workerE2E: new NodeWorkerE2EClient(identity.wallet, this._workerPolicy()),
      },
    );

    if (this._buyerNegotiator && this._config.autoReconcileBuyerChannels !== false) {
      const reconcile = (): void => { void this.reconcileBuyerChannels(); };
      this._rpcHealth?.onReady(reconcile);
      reconcile();
      this._buyerReconcileTimer = setInterval(reconcile, BUYER_CHANNEL_RECONCILE_INTERVAL_MS);
      this._buyerReconcileTimer.unref?.();
    }

    debugLog(`[Node] Buyer ready — DHT running on port ${this._dht!.getPort()}`);
  }

  private _handleIncomingConnection(conn: PeerConnection): void {
    debugLog(`[Node] Incoming connection from ${conn.remotePeerId.slice(0, 12)}...`);
    const buyerPeerId = conn.remotePeerId;

    const logTransport = (): void => {
      debugLog(`[Node] Connection with ${conn.remotePeerId.slice(0, 12)}... open via ${conn.transportDescription}`);
    };
    if (conn.state === ConnectionState.Open || conn.state === ConnectionState.Authenticated) {
      logTransport();
    } else {
      const onState = (state: ConnectionState): void => {
        if (state === ConnectionState.Open) {
          conn.off("stateChange", onState);
          logTransport();
        }
      };
      conn.on("stateChange", onState);
    }

    // Create PaymentMux alongside ProxyMux (seller-side)
    const paymentMux = new PaymentMux(conn);
    const verificationMux = new VerificationMux(conn);
    if (this._sellerPaymentManager) {
      const spm = this._sellerPaymentManager;
      paymentMux.onSpendingAuth((payload) => {
        void spm.handleSpendingAuth(buyerPeerId, payload, paymentMux)
          .then((status) => {
            if (status === 'rejected') {
              debugWarn(`[Node] SpendingAuth rejected for buyer ${buyerPeerId.slice(0, 12)}... — notifying via payment:auth-rejected event`);
              this.emit('payment:auth-rejected', { buyerPeerId, reason: 'invalid_or_non_monotonic' });
            }
          })
          .catch((err) => {
            debugWarn(`[Node] SpendingAuth handler error for ${buyerPeerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
          });
      });
      paymentMux.onCloseChannelRequest((payload) => {
        void spm.handleCloseChannelRequest(buyerPeerId, payload, paymentMux)
          .then((result) => {
            paymentMux.sendCloseChannelResult(result);
            if (result.status === 'closed') {
              this.emit('payment:channel-closed', {
                buyerPeerId,
                channelId: result.channelId,
                txHash: result.txHash,
                finalAmount: result.finalAmount,
              });
            }
          })
          .catch((err) => {
            debugWarn(`[Node] CloseChannelRequest handler error for ${buyerPeerId.slice(0, 12)}...: ${formatRpcErrorForLog(err)}`);
            paymentMux.sendCloseChannelResult({
              version: 1,
              channelId: payload.channelId,
              status: 'rejected',
              code: 'close_failed',
              reason: 'could not process channel close request',
            });
          });
      });
    } else {
      paymentMux.onSpendingAuth(() => {
        debugWarn(`[Node] SpendingAuth rejected — SellerPaymentManager not configured`);
      });
      paymentMux.onCloseChannelRequest((payload) => {
        paymentMux.sendCloseChannelResult({
          version: 1,
          channelId: payload.channelId,
          status: 'rejected',
          code: 'unsupported',
          reason: 'This peer has no payment manager configured',
        });
      });
    }
    if (this._sellerFreeUsageManager) {
      const freeUsage = this._sellerFreeUsageManager;
      paymentMux.onFreeUsageOpen((payload) => {
        freeUsage.handleOpen(buyerPeerId, payload, paymentMux, conn.remoteAddress ?? null);
      });
      paymentMux.onFreeUsageAuth((payload) => {
        freeUsage.handleAuth(buyerPeerId, payload, paymentMux);
      });
    } else {
      paymentMux.onFreeUsageOpen(() => {
        debugWarn(`[Node] FreeUsageOpen ignored — SellerFreeUsageManager not configured`);
      });
      paymentMux.onFreeUsageAuth(() => {
        debugWarn(`[Node] FreeUsageAuth ignored — SellerFreeUsageManager not configured`);
      });
    }
    this._paymentMuxes.set(buyerPeerId, paymentMux);
    this._muxConnections.set(verificationMux, conn);
    this._verificationMuxes.set(buyerPeerId, verificationMux);

    // Deposit-sweep relaying (seller side, opt-out)
    const sweepMux = new SweepMux(conn);
    if (this._depositRelayer) {
      const relayer = this._depositRelayer;
      sweepMux.onSweepRequest((payload) => {
        void relayer.handleSweepRequest(buyerPeerId, payload, sweepMux).catch((err) => {
          debugWarn(`[Node] Sweep relay handler error for ${buyerPeerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
        });
      });
      sweepMux.onTransferRequest((payload) => {
        void relayer.handleTransferRequest(buyerPeerId, payload, sweepMux).catch((err) => {
          debugWarn(`[Node] Transfer relay handler error for ${buyerPeerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
        });
      });
    }
    this._muxConnections.set(sweepMux, conn);
    this._sweepMuxes.set(buyerPeerId, sweepMux);

    const { mux } = this._sellerHandler!.handleConnection(conn, buyerPeerId, paymentMux, verificationMux);

    this._muxConnections.set(mux, conn);
    this._muxes.set(buyerPeerId, mux);
    this._wireConnection(conn, buyerPeerId);
    this._inboundIdle?.track(buyerPeerId, conn);
    this.emit("connection", conn);
  }

  private async _initializePayments(dataDir: string): Promise<void> {
    const payments = this._config.payments;
    if (!payments || !payments.enabled) {
      return;
    }

    const fallbackRpcUrls = payments.fallbackRpcUrls;
    const paymentsDir = join(dataDir, "payments");

    // Shared store for paid and free channel accounting.
    if (!this._channelStore) {
      try {
        this._channelStore = new ChannelStore(paymentsDir);
        debugLog("[Node] ChannelStore initialized");
      } catch (err) {
        debugWarn(`[Node] ChannelStore unavailable: ${err instanceof Error ? err.message : err}`);
      }
    }

    // Background RPC reachability: a down RPC at startup must not disable
    // payments for the session — signing is off-chain. Call sites consult
    // `reachable` to skip best-effort on-chain reads until the first success.
    if (payments.rpcUrl && !this._rpcHealth) {
      this._rpcHealth = new RpcHealthMonitor({
        rpcUrls: [payments.rpcUrl, ...(payments.fallbackRpcUrls ?? [])],
      });
      this._rpcHealth.onReady(() => {
        debugLog("[Node] Chain RPC reachable — on-chain reads enabled");
        this.emit("payments:rpc-ready");
      });
      this._rpcHealth.start();
    }

    // Initialize DepositsClient
    if (payments.rpcUrl && payments.depositsAddress && payments.usdcAddress) {
      this._depositsClient = new DepositsClient({
        rpcUrl: payments.rpcUrl,
        ...(fallbackRpcUrls ? { fallbackRpcUrls } : {}),
        contractAddress: payments.depositsAddress,
        usdcAddress: payments.usdcAddress,
        ...(payments.chainId ? { evmChainId: payments.chainId } : {}),
      });
      debugLog(`[Node] DepositsClient initialized (contract=${payments.depositsAddress.slice(0, 10)}...)`);
    }

    // Initialize ChannelsClient
    if (payments.rpcUrl && payments.channelsAddress) {
      this._channelsClient = new ChannelsClient({
        rpcUrl: payments.rpcUrl,
        ...(fallbackRpcUrls ? { fallbackRpcUrls } : {}),
        contractAddress: payments.channelsAddress,
        ...(payments.chainId ? { evmChainId: payments.chainId } : {}),
      });
      debugLog(`[Node] ChannelsClient initialized (contract=${payments.channelsAddress.slice(0, 10)}...)`);

      const channelsClientRef = this._channelsClient;
      const isOperatorAbi = ["function isOperator(address) view returns (bool)"];
      const SELLER_CONTRACTS_MAX = 256;
      const sellerContracts = new Map<string, EthersContract>();
      this._sellerAddressResolver = new SellerAddressResolver({
        isOperator: async (sellerContract: string, peerAddress: string) => {
          let contract = sellerContracts.get(sellerContract);
          if (contract) {
            sellerContracts.delete(sellerContract);
            sellerContracts.set(sellerContract, contract);
          } else {
            contract = new EthersContract(sellerContract, isOperatorAbi, payments.readProvider ?? channelsClientRef!.provider);
            if (sellerContracts.size >= SELLER_CONTRACTS_MAX) {
              const oldest = sellerContracts.keys().next().value;
              if (oldest !== undefined) sellerContracts.delete(oldest);
            }
            sellerContracts.set(sellerContract, contract);
          }
          return await contract.getFunction("isOperator")(peerAddress) as boolean;
        },
      });
      debugLog(`[Node] SellerAddressResolver initialized`);
    }

    // Initialize FreeUsageClient
    if (payments.rpcUrl && payments.freeUsageAddress) {
      this._freeUsageClient = new FreeUsageClient({
        rpcUrl: payments.rpcUrl,
        ...(fallbackRpcUrls ? { fallbackRpcUrls } : {}),
        contractAddress: payments.freeUsageAddress,
        ...(payments.chainId ? { evmChainId: payments.chainId } : {}),
      });
      debugLog(`[Node] FreeUsageClient initialized (contract=${payments.freeUsageAddress.slice(0, 10)}...)`);

      if (this._identity) {
        const freeUsageConfig = {
          rpcUrl: payments.rpcUrl,
          ...(fallbackRpcUrls ? { fallbackRpcUrls } : {}),
          freeUsageContractAddress: payments.freeUsageAddress,
          chainId: payments.chainId ?? 8453,
          ...(this._config.freeUsage ?? {}),
        };
        this._buyerFreeUsageManager = new BuyerFreeUsageManager(
          this._identity,
          {
            chainId: freeUsageConfig.chainId,
            freeUsageContractAddress: freeUsageConfig.freeUsageContractAddress,
            defaultAuthDurationSecs: payments.defaultAuthDurationSecs ?? 3600,
            disableMetadataV2Services: payments.disableMetadataV2Services ?? false,
          },
          this._sellerAddressResolver ?? undefined,
          this._channelStore ?? undefined,
        );
        if (this._config.role === 'seller') {
          this._sellerFreeUsageManager = new SellerFreeUsageManager(this._identity, freeUsageConfig, this._sellerFreeTierLimiter);
        }
      }
    }

    // Initialize StakingClient
    if (payments.rpcUrl && payments.stakingAddress && payments.usdcAddress) {
      this._stakingClient = new StakingClient({
        rpcUrl: payments.rpcUrl,
        ...(fallbackRpcUrls ? { fallbackRpcUrls } : {}),
        contractAddress: payments.stakingAddress,
        usdcAddress: payments.usdcAddress,
        ...(payments.chainId ? { evmChainId: payments.chainId } : {}),
      });
      debugLog(`[Node] StakingClient initialized (contract=${payments.stakingAddress.slice(0, 10)}...)`);
    }
    if (this._channelsClient && payments.stakingAddress && payments.channelsAddress) {
      this._trustSignalsClient = new TrustSignalsClient(payments.readProvider ?? this._channelsClient.provider, {
        sellerRegistry: payments.stakingAddress,
        channels: payments.channelsAddress,
        ...(payments.sellerPoolsAddress ? { sellerPools: payments.sellerPoolsAddress } : {}),
        ...(payments.usageAccountingAddress ? { usageAccounting: payments.usageAccountingAddress } : {}),
        ...(payments.washTradingRegistryAddress ? { washTradingRegistry: payments.washTradingRegistryAddress } : {}),
      });
      debugLog(`[Node] TrustSignalsClient initialized (pools=${Boolean(payments.sellerPoolsAddress)} usage=${Boolean(payments.usageAccountingAddress)} wash=${Boolean(payments.washTradingRegistryAddress)})`);
    }
    if (this._channelsClient && payments.verificationContractAddress) {
      this._verificationSignalsClient = new VerificationSignalsClient(
        payments.readProvider ?? this._channelsClient.provider,
        payments.verificationContractAddress,
        payments.verificationResultsAddress,
        payments.verificationPointsPolicyAddress,
      );
      debugLog(`[Node] VerificationSignalsClient initialized (contract=${payments.verificationContractAddress.slice(0, 10)}...)`);
    }

    // Initialize IdentityClient (ERC-8004 IdentityRegistry)
    if (payments.rpcUrl && payments.identityRegistryAddress) {
      this._identityClient = new IdentityClient({
        rpcUrl: payments.rpcUrl,
        ...(fallbackRpcUrls ? { fallbackRpcUrls } : {}),
        contractAddress: payments.identityRegistryAddress,
        ...(payments.chainId ? { evmChainId: payments.chainId } : {}),
      });
      debugLog(`[Node] IdentityClient initialized (contract=${payments.identityRegistryAddress.slice(0, 10)}...)`);
    }

    // Initialize SellerPaymentManager for seller role
    if (this._config.role === 'seller' && this._identity && this._channelStore &&
        payments.rpcUrl && payments.channelsAddress) {
      const depositsClient = this._depositsClient;
      const sellerConfig: SellerPaymentConfig = {
        rpcUrl: payments.rpcUrl,
        ...(fallbackRpcUrls ? { fallbackRpcUrls } : {}),
        channelsContractAddress: payments.channelsAddress,
        chainId: payments.chainId ?? 8453,
        dataDir: paymentsDir,
        ...(payments.minBudgetPerRequest ? { minBudgetPerRequest: payments.minBudgetPerRequest } : {}),
        ...(payments.suggestedReserveAmount ? { suggestedReserveAmount: payments.suggestedReserveAmount } : {}),
        ...(payments.minSettleDelta ? { minSettleDelta: payments.minSettleDelta } : {}),
        ...(payments.serveWhileClosePending !== undefined
          ? { serveWhileClosePending: payments.serveWhileClosePending }
          : {}),
        ...(payments.settlementIdleMs !== undefined ? { settlementIdleMs: payments.settlementIdleMs } : {}),
        ...(payments.closeIdleMs !== undefined ? { closeIdleMs: payments.closeIdleMs } : {}),
        onChannelEnded: (channelId, channelsAddress, latestAuth, pool) => this._releaseColonyPoolHeld(channelId, channelsAddress, latestAuth, pool),
        endedChannelPool: (channel) => this._endedColonyPool(channel),
        onReserveFailed: (failure) => this.emit('payment:reserve-failed', failure),
        ...(depositsClient
          ? { readBuyerAvailableDeposit: async (buyerEvmAddr: string) => (await depositsClient.getBuyerBalance(buyerEvmAddr)).available }
          : {}),
      };
      this._sellerPaymentManager = new SellerPaymentManager(
        this._identity,
        sellerConfig,
        this._channelStore,
        (buyerPeerId) => this._paymentMuxes.get(buyerPeerId as PeerId),
      );
      const flaggedBuyers = new FlaggedPeers(join(this._config.dataDir ?? join(homedir(), ".antseed"), "flagged-buyers.json"));
      this._flaggedBuyers = flaggedBuyers;
      this._sellerPaymentManager.onBuyerFlagged = (buyerPeerId, reason) => {
        if (!flaggedBuyers.flag(buyerPeerId, reason)) return;
        debugWarn(`[Node] Flagged buyer ${buyerPeerId.slice(0, 12)}...: ${reason}. Its requests are refused from now on.`);
        this.emit('buyer:flagged', { buyerPeerId, reason });
      };
      debugLog(`[Node] SellerPaymentManager initialized`);

      // Deposit-sweep relayer (opt-out — ON by default when the chain has a relay)
      const relayerConfig = this._config.relayer;
      if (relayerConfig?.enabled !== false && payments.depositRelayAddress && payments.usdcAddress) {
        this._depositRelayer = new DepositRelayer(this._identity, {
          rpcUrl: payments.rpcUrl,
          ...(fallbackRpcUrls ? { fallbackRpcUrls } : {}),
          relayAddress: payments.depositRelayAddress,
          usdcAddress: payments.usdcAddress,
          evmChainId: payments.chainId ?? 8453,
          ...(relayerConfig?.minProfitBaseUnits !== undefined
            ? { minProfitBaseUnits: BigInt(relayerConfig.minProfitBaseUnits) }
            : {}),
          ...(relayerConfig?.maxInFlight !== undefined ? { maxInFlight: relayerConfig.maxInFlight } : {}),
          ...(relayerConfig?.maxPerPeerPerMinute !== undefined
            ? { maxPerPeerPerMinute: relayerConfig.maxPerPeerPerMinute }
            : {}),
          ...(payments.ethUsdPriceFeedAddress ? { ethUsdPriceFeedAddress: payments.ethUsdPriceFeedAddress } : {}),
          onFailure: (failure) => this.emit('sweep:relay-failed', failure),
        });
        debugLog(`[Node] DepositRelayer initialized (relay=${payments.depositRelayAddress.slice(0, 10)}...)`);
      }

      // Startup recovery: validate hydrated channels against on-chain state, then check timeouts.
      // The timeout check is not awaited: it settles or closes each stale channel with its own
      // transaction, and startup must not wait for a backlog of them.
      await this._sellerPaymentManager.validateHydratedChannels();
      void this._sellerPaymentManager.checkTimeouts().catch((err: unknown) => {
        debugWarn(`[Node] Startup channel timeout check failed: ${err instanceof Error ? err.message : err}`);
      });

      // Initialize CloseRequested polling cursor to current block
      try {
        this._closeRequestedFromBlock = await this._sellerPaymentManager.channelsClient.getBlockNumber();
      } catch {
        this._closeRequestedFromBlock = 0;
      }

      // Start periodic timeout checker + CloseRequested poller (every 60s)
      this._timeoutCheckerInterval = setInterval(() => {
        void this._sellerPaymentManager?.checkTimeouts();
        if (this._sellerPaymentManager) {
          void this._sellerPaymentManager.pollCloseRequested(this._closeRequestedFromBlock).then((nextBlock) => {
            this._closeRequestedFromBlock = nextBlock;
          });
        }
      }, 60_000);
      if (typeof (this._timeoutCheckerInterval as { unref?: () => void }).unref === "function") {
        (this._timeoutCheckerInterval as { unref: () => void }).unref();
      }
    }

    if (!this._metering) {
      // Metering storage is only initialized for sellers — buyers don't need it.
      if (this._config.role === 'seller') {
        debugWarn("[Node] Payments enabled but metering storage is unavailable; skipping balance manager wiring");
      }
      return;
    }

    this._balanceManager = new BalanceManager();
    await this._balanceManager.load(paymentsDir).catch((err) => {
      debugWarn(`[Node] Failed to load payment balances: ${err instanceof Error ? err.message : err}`);
    });
  }

  /**
   * Stores each seller-signed response receipt and reports its verdict as a
   * `response-auth` event, so the buyer's routing can demote a seller whose
   * receipts do not match what it sent. Reported even without storage, and
   * only with the request's own context: the seller and service a receipt
   * names are the seller's claim, and must not decide who gets the blame.
   */
  private readonly _responseAuthSink: ResponseAuthSink = {
    insertResponseAuth: (record, context) => {
      if (context) {
        const event: ResponseAuthEvent = {
          requestId: record.requestId,
          sellerPeerId: context.sellerPeerId,
          advertisedService: context.requestedService,
          verified: record.verified,
          verificationError: record.verificationError,
        };
        this.emit('response-auth', event);
      }
      this._verificationStorage?.insertResponseAuth(record);
    },
  };

  private _initializeVerificationStorage(dataDir: string): void {
    if (this._verificationStorage) return;
    try {
      this._verificationStorage = new VerificationStorage(join(dataDir, "verification.db"));
      this._verificationSampler = new VerificationSampler(
        this._config.verification?.samplesDir ?? join(dataDir, "verification_samples"),
        {
          sampleRate: this._config.verification?.sampleRate,
          maxSampleBytes: this._config.verification?.maxSampleBytes,
          sampleRetentionMs: this._config.verification?.sampleRetentionMs,
          maxTotalSampleBytes: this._config.verification?.maxTotalSampleBytes,
          maxSampleCount: this._config.verification?.maxSampleCount,
        },
      );
      this._verificationRetention = new VerificationRetention({
        storage: this._verificationStorage,
        sampler: this._verificationSampler,
        responseAuthRetentionMs: this._config.verification?.responseAuthRetentionMs,
      });
      this._verificationRetention.start();
      debugLog("[Node] Verification storage initialized");
    } catch (err) {
      debugWarn(`[Node] Verification storage unavailable: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async _getOrCreateConnection(peer: PeerInfo): Promise<PeerConnection> {
    if (!this._connectionManager || !this._identity) {
      throw buyerFault("Node not started", "node-not-started");
    }
    return getOrOpenOutboundConnection(
      this._connectionManager,
      peer,
      this._peerCapabilities,
      (conn) => this._wireConnection(conn, peer.peerId),
      { allowPrivateAddresses: this._allowsPrivateAddresses() },
    );
  }

  private _getOrCreateMux(peerId: PeerId, conn: PeerConnection): ProxyMux {
    return bindPeerMux(
      peerId,
      conn,
      this._muxes,
      this._muxConnections,
      () => new ProxyMux(conn, { maxUploadBodyBytes: this._config.maxUploadBodyBytes }),
      (existing) => existing.abortPendingUploads(),
    );
  }

  private _getOrCreateVerificationMux(peerId: PeerId, conn: PeerConnection): VerificationMux {
    return bindPeerMux(
      peerId,
      conn,
      this._verificationMuxes,
      this._muxConnections,
      () => new VerificationMux(conn),
      (existing) => existing.close(),
    );
  }

  private _getOrCreateSweepMux(peerId: PeerId, conn: PeerConnection): SweepMux {
    return bindPeerMux(
      peerId,
      conn,
      this._sweepMuxes,
      this._muxConnections,
      () => {
        const mux = new SweepMux(conn);
        // Buyer side: surface relayer progress reports as node events.
        mux.onSweepReceipt((payload: SweepReceiptPayload) => {
          this.emit('sweep:receipt', { peerId, payload });
        });
        return mux;
      },
    );
  }

  /**
   * Offer a signed deposit-sweep request to connected relayers ONE AT A TIME.
   * Broadcasting to everyone makes relayers race the same EIP-3009 nonce and
   * the losers burn gas on reverted transactions; offering sequentially gives
   * each relayer an uncontested window. Candidates are shuffled so no single
   * relayer always gets first refusal. A relayer that reports 'rejected' (or
   * stays silent past `perPeerTimeoutMs`) forfeits its turn; 'confirmed', or
   * 'submitted' not followed by 'rejected' within `submitFailureGraceMs`, ends
   * the round. A relayer that accepted a sweep and then reported its submission
   * failed loses its turn and is offered sweeps last for a while. Progress still arrives as 'sweep:receipt'
   * events, and the wire protocol is unchanged — relayers need no upgrade.
   */
  async dispatchSweepRequest(
    payload: SweepRequestPayload,
    opts?: { perPeerTimeoutMs?: number; submitFailureGraceMs?: number },
  ): Promise<{ offered: number; accepted: boolean }> {
    const { offered, accepted } = await this._offerToRelayers(
      CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1, payload, (mux) => mux.sendSweepRequest(payload), opts,
    );
    return { offered, accepted };
  }

  /**
   * Offer a payer's signed USDC transfer into this buyer's wallet (an x402 top-up) to relayers that
   * advertise {@link CONNECTION_CAPABILITY_RELAYS_TRANSFERS_V1}, one at a time, as
   * {@link dispatchSweepRequest} offers a sweep. `attempted` counts every relayer the request was
   * handed to, including any whose send threw: once it is above zero, the payment may be on its way
   * to the chain, whatever the relayers report. Only the chain says whether it landed.
   */
  async dispatchTransferRequest(
    payload: TransferRequestPayload,
    opts?: { perPeerTimeoutMs?: number; submitFailureGraceMs?: number },
  ): Promise<{ offered: number; accepted: boolean; attempted: number }> {
    return this._offerToRelayers(
      CONNECTION_CAPABILITY_RELAYS_TRANSFERS_V1, payload, (mux) => mux.sendTransferRequest(payload), opts,
    );
  }

  /**
   * Offer a request to connected relayers with `capability`, one at a time in random order (a relayer
   * whose last accepted request failed goes last), until one confirms or accepts it. Receipts are
   * correlated by the request's `nonce`.
   */
  private async _offerToRelayers(
    capability: string,
    payload: { nonce: string; validBefore: number },
    send: (mux: SweepMux) => void,
    opts?: { perPeerTimeoutMs?: number; submitFailureGraceMs?: number },
  ): Promise<{ offered: number; accepted: boolean; attempted: number }> {
    if (!this._connectionManager) {
      throw new Error('Node not started');
    }
    const perPeerTimeoutMs = opts?.perPeerTimeoutMs ?? DEFAULT_SWEEP_OFFER_TIMEOUT_MS;

    const candidates: Array<{ peerId: PeerId; conn: PeerConnection }> = [];
    const skipped: Array<{ peerId: PeerId; conn: PeerConnection }> = [];
    const now = Date.now();
    for (const peerId of this._muxes.keys()) {
      const capabilities = this._peerCapabilities.get(peerId);
      if (!capabilities?.has(capability)) continue;
      const conn = this._connectionManager.getConnection(peerId);
      if (!conn) continue;
      if (conn.state !== ConnectionState.Open && conn.state !== ConnectionState.Authenticated) continue;
      const failedUntil = this._failedSweepRelayers.get(peerId);
      if (failedUntil !== undefined && failedUntil <= now) this._failedSweepRelayers.delete(peerId);
      (failedUntil !== undefined && failedUntil > now ? skipped : candidates).push({ peerId, conn });
    }
    for (let i = candidates.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!];
    }
    // A relayer whose last accepted request failed is asked only when no other relayer takes it.
    candidates.push(...skipped);

    const submitFailureGraceMs = opts?.submitFailureGraceMs ?? SWEEP_SUBMIT_FAILURE_GRACE_MS;
    const wantNonce = payload.nonce.toLowerCase();
    // Watch the whole offer before making it: a relayer's 'submitted' and 'rejected' can arrive together.
    const outcomes = this._watchSweepOutcomes(wantNonce);
    let offered = 0;
    let attempted = 0;
    for (const { peerId, conn } of candidates) {
      // Stop offering when the authorization is too close to expiry for a
      // relayer to safely land it (mirrors the relayer's own guard).
      const nowSecs = Math.floor(Date.now() / 1000);
      if (nowSecs >= payload.validBefore - MIN_SWEEP_DISPATCH_VALIDITY_SECS) break;
      attempted++;
      try {
        send(this._getOrCreateSweepMux(peerId, conn));
      } catch (err) {
        debugWarn(`[Node] Failed to offer relay request to ${peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
        continue;
      }
      offered++;
      const receipt = await this._waitForSweepReceipt(peerId, wantNonce, perPeerTimeoutMs);
      if (receipt?.status === 'confirmed') return { offered, accepted: true, attempted };
      if (receipt?.status === 'submitted') {
        // A relayer says 'submitted' before it sends the transaction, so one that then cannot send it
        // (a wallet without the ETH for gas, an RPC refusing the tx) reports 'rejected' moments
        // later. Give the request to the next relayer then, instead of leaving it to the buyer's
        // next retry while every round stops at the same kind of relayer.
        const failed = outcomes.failed(peerId)
          || (await this._waitForSweepReceipt(peerId, wantNonce, submitFailureGraceMs))?.status === 'rejected';
        if (!failed) return { offered, accepted: true, attempted };
      }
      // 'rejected' or silence — pass the opportunity to the next relayer.
    }
    outcomes.stop();
    return { offered, accepted: false, attempted };
  }

  /**
   * Until stopped or SWEEP_OUTCOME_WATCH_MS pass, remember any relayer that accepts `authNonce`
   * ('submitted') and then reports it could not submit it, so later sweeps go to it last.
   * `failed(peerId)` says whether that relayer has done so for this sweep.
   */
  private _watchSweepOutcomes(authNonce: string): { stop: () => void; failed: (peerId: string) => boolean } {
    const accepted = new Set<string>();
    const failed = new Set<string>();
    const listener = (event: { peerId: string; payload: SweepReceiptPayload }): void => {
      if (event.payload.authNonce.toLowerCase() !== authNonce) return;
      if (event.payload.status === 'submitted') accepted.add(event.peerId);
      else if (event.payload.status === 'rejected' && accepted.has(event.peerId)) {
        failed.add(event.peerId);
        this._failedSweepRelayers.set(event.peerId as PeerId, Date.now() + FAILED_SWEEP_RELAYER_COOLDOWN_MS);
      }
    };
    const timer = setTimeout(() => cleanup(), SWEEP_OUTCOME_WATCH_MS);
    timer.unref?.();
    const cleanup = (): void => {
      clearTimeout(timer);
      this.off('sweep:receipt', listener);
    };
    this.on('sweep:receipt', listener);
    return { stop: cleanup, failed: (peerId) => failed.has(peerId) };
  }

  /** Resolve with the first 'sweep:receipt' from `peerId` for `authNonce`
   *  (lowercased), or null after `timeoutMs`. */
  private _waitForSweepReceipt(
    peerId: PeerId,
    authNonce: string,
    timeoutMs: number,
  ): Promise<SweepReceiptPayload | null> {
    return new Promise((resolve) => {
      const listener = (event: { peerId: string; payload: SweepReceiptPayload }): void => {
        if (event.peerId !== peerId) return;
        if (event.payload.authNonce.toLowerCase() !== authNonce) return;
        cleanup();
        resolve(event.payload);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        this.off('sweep:receipt', listener);
      };
      this.on('sweep:receipt', listener);
    });
  }

  /**
   * Broadcast a signed deposit-sweep request to all currently connected peers.
   * Relayers submit it on-chain permissionlessly; progress reports arrive as
   * 'sweep:receipt' events. Returns the number of peers the request was sent to.
   * Prefer {@link dispatchSweepRequest} — simultaneous broadcast makes relayers
   * race each other and losers burn gas on reverted transactions.
   */
  broadcastSweepRequest(payload: SweepRequestPayload): number {
    if (!this._connectionManager) {
      throw new Error('Node not started');
    }
    let sent = 0;
    for (const peerId of this._muxes.keys()) {
      const capabilities = this._peerCapabilities.get(peerId);
      if (!capabilities?.has(CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1)) continue;
      const conn = this._connectionManager.getConnection(peerId);
      if (!conn) continue;
      if (conn.state !== ConnectionState.Open && conn.state !== ConnectionState.Authenticated) continue;
      try {
        this._getOrCreateSweepMux(peerId, conn).sendSweepRequest(payload);
        sent++;
      } catch (err) {
        debugWarn(`[Node] Failed to send sweep request to ${peerId.slice(0, 12)}...: ${err instanceof Error ? err.message : err}`);
      }
    }
    return sent;
  }

  // Isolated local networks (noOfficialBootstrap + allowPrivateIPs) opt in unless explicitly overridden.
  private _allowsPrivateAddresses(): boolean {
    if (this._config.allowPrivateAddresses !== undefined) {
      return this._config.allowPrivateAddresses;
    }
    return isPrivateDiscoveryNetwork(this._config);
  }

  private _resolvePeerAddresses(result: LookupResult): Pick<PeerInfo, 'publicAddress' | 'discoveryAddress'> {
    const allowPrivate = this._allowsPrivateAddresses();
    const discoveryAddress = (allowPrivate || !isBlockedHost(result.host))
      ? formatPublicAddress(result.host, result.port)
      : undefined;
    const metadataPublicAddress = result.metadata.publicAddress?.trim();
    if (metadataPublicAddress) {
      const parsed = parsePublicAddress(metadataPublicAddress);
      if (parsed !== null) {
        if (allowPrivate || !isBlockedHost(parsed.host)) {
          const publicAddress = formatPublicAddress(parsed.host, parsed.port);
          return {
            publicAddress,
            ...(discoveryAddress && discoveryAddress !== publicAddress ? { discoveryAddress } : {}),
          };
        }
        debugWarn(`[Node] Ignoring blocked metadata publicAddress ${metadataPublicAddress} from ${result.host}:${result.port}`);
      }
    }
    if (!discoveryAddress) {
      debugWarn(`[Node] Ignoring blocked DHT endpoint ${result.host}:${result.port}`);
      return {};
    }
    return { publicAddress: discoveryAddress };
  }

  private _lookupResultToPeerInfo(result: LookupResult): PeerInfo {
    const displayName = sanitizePeerDisplayName(result.metadata.displayName);
    const providers = result.metadata.providers.map((p) => p.provider);
    const firstProvider = result.metadata.providers[0];
    const matrices = mergeProviderAnnouncements(result.metadata.providers);
    const nonEmpty = <T extends object>(matrix: T): T | undefined => (Object.keys(matrix).length > 0 ? matrix : undefined);
    const providerPricing = nonEmpty(matrices.providerPricing);
    const providerServiceCategories = nonEmpty(matrices.providerServiceCategories);
    const providerServiceApiProtocols = nonEmpty(matrices.providerServiceApiProtocols);
    const providerServiceUnitBillingModels = nonEmpty(matrices.providerServiceUnitBillingModels);
    const providerServiceCapabilities = nonEmpty(matrices.providerServiceCapabilities);
    const providerServiceHealth = nonEmpty(matrices.providerServiceHealth);
    const providerServicePerformance = nonEmpty(matrices.providerServicePerformance);

    return {
      peerId: result.metadata.peerId,
      displayName,
      // `metadata.timestamp` is signed by the seller and validated against this
      // buyer's clock in PeerLookup. After acceptance, store the buyer-local
      // observation time so downstream cache TTLs (buyer.state.json hydration,
      // desktop online badges, carry-forward windows) compare timestamps from
      // the same clock.
      lastSeen: result.metadata.resolvedAtMs ?? Date.now(),
      metadata: result.metadata,
      providers,
      ...(result.metadata.capabilities && result.metadata.capabilities.length > 0
        ? { capabilities: [...result.metadata.capabilities] }
        : {}),
      ...this._resolvePeerAddresses(result),
      ...(providerPricing ? { providerPricing } : {}),
      ...(providerServiceCategories ? { providerServiceCategories } : {}),
      ...(providerServiceApiProtocols ? { providerServiceApiProtocols } : {}),
      ...(providerServiceUnitBillingModels ? { providerServiceUnitBillingModels } : {}),
      ...(providerServiceCapabilities ? { providerServiceCapabilities } : {}),
      ...(providerServiceHealth ? { providerServiceHealth } : {}),
      ...(providerServicePerformance ? { providerServicePerformance } : {}),
      defaultInputUsdPerMillion: firstProvider?.defaultPricing.inputUsdPerMillion,
      defaultOutputUsdPerMillion: firstProvider?.defaultPricing.outputUsdPerMillion,
      defaultCachedInputUsdPerMillion: firstProvider?.defaultPricing.cachedInputUsdPerMillion,
      maxConcurrency: firstProvider?.maxConcurrency,
      currentLoad: firstProvider?.currentLoad,
      // channelCount/ghostCount are taken from seller-announced metadata as a
      // starting value. `discoverPeers`' verifyOne then reads the contract
      // directly and overwrites these fields with the authoritative values
      // (and populates volume + lastSettled, which sellers never announce).
      onChainChannelCount: result.metadata.onChainChannelCount,
      onChainGhostCount: result.metadata.onChainGhostCount,
    };
  }

  /** Replace the buyer's free-tier delegations; later requests send the new set. */
  setFreeTierDelegations(delegations: FreeTierDelegation[]): void {
    this._config.freeTierDelegations = [...delegations];
  }

  /** Header value carrying the unexpired delegations to `buyerAddress`, or null when there are none. */
  private _freeTierDelegationsHeader(buyerAddress: string): string | null {
    const nowSeconds = Date.now() / 1000;
    const delegations = (this._config.freeTierDelegations ?? []).filter((delegation) =>
      delegation.buyer.toLowerCase() === buyerAddress.toLowerCase() && delegation.expiresAt > nowSeconds);
    return delegations.length > 0 ? encodeFreeTierDelegationsHeader(delegations) : null;
  }

  /**
   * Back staked free-tier tiers with on-chain reads: the positions of the
   * buyer and of every staker that signed a delegation to it in this seller's
   * pool. Without the seller pools contract every buyer keeps the base limits
   * and no tiers are advertised.
   */
  /**
   * Free-tier programs to advertise within what is left of the peer
   * capability limit. Programs that do not fit are still enforced; buyers
   * learn them from the seller's refusals instead.
   */
  /**
   * Offered services by whether some provider charges for them (tokens or any
   * priced unit-billing model), as the request handler decides it. A paid
   * service's allowance never admits a free-usage channel; the free ones decide admission.
   */
  private _offeredServicesByPrice(): { paid: string[]; free: string[] } {
    const paid = new Set<string>();
    const offered = new Set<string>();
    for (const provider of this._providers) {
      for (const service of provider.services) {
        offered.add(service);
        if (isPricedProviderService(provider, service)) paid.add(service);
      }
    }
    return { paid: [...paid], free: [...offered].filter((service) => !paid.has(service)) };
  }

  private _freeTierCapabilities(usedCapabilities: number): string[] {
    const limiter = this._sellerFreeTierLimiter;
    if (!limiter) return [];
    const capabilities = limiter.capabilities(MAX_PEER_CAPABILITIES - usedCapabilities);
    if (capabilities.length < limiter.capabilities().length) {
      debugWarn(
        `[Node] Not every free-tier program fits in peer metadata (${MAX_PEER_CAPABILITIES} capabilities max); ` +
        `the rest are enforced but not advertised`,
      );
    }
    return capabilities;
  }

  private _initializeFreeTierStakeResolver(identity: Identity): void {
    const limiter = this._sellerFreeTierLimiter;
    const payments = this._config.payments;
    if (!limiter || !limiter.hasStakeTiers) return;
    if (!payments?.rpcUrl || !payments.sellerPoolsAddress) {
      debugLog("[Node] Staked free-tier tiers disabled: seller pools contract not configured");
      return;
    }
    const sellerPools = new SellerPoolsClient({
      rpcUrl: payments.rpcUrl,
      ...(payments.fallbackRpcUrls ? { fallbackRpcUrls: payments.fallbackRpcUrls } : {}),
      contractAddress: payments.sellerPoolsAddress,
      // Only stake writes use the token; the free tier only reads.
      antsTokenAddress: "0x0000000000000000000000000000000000000000",
      ...(payments.chainId ? { evmChainId: payments.chainId } : {}),
    });
    const sellerAddress = this._config.sellerContract?.sellerContract ?? identity.wallet.address;
    limiter.setStakeResolver(new FreeTierStakeResolver({
      sellerAgentId: () => sellerPools.agentIdForSeller(sellerAddress),
      currentEpoch: () => sellerPools.currentEpoch(),
      stakerPositions: (staker, agentId, epoch) => sellerPools.stakerPositionsInPool(staker, agentId, epoch),
    }), payments.chainId ?? 8453);
    debugLog(`[Node] Staked free-tier tiers enabled (pools=${payments.sellerPoolsAddress.slice(0, 10)}...)`);
  }

  private _warnIfFreeUsageMeteringUnavailable(): void {
    if (this._sellerFreeUsageManager || !this._hasFreePricedService()) return;
    const missingAddress = !this._config.payments?.freeUsageAddress;
    debugWarn(
      `[Node] Zero-priced service advertised but AntseedFreeUsage is not configured` +
      `${missingAddress ? ' (payments.freeUsageAddress missing)' : ''}. ` +
      `Free requests will be served without on-chain usage proofs.`,
    );
  }

  private _hasFreePricedService(): boolean {
    for (const provider of this._providers) {
      if (provider.services.length === 0 && this._isZeroPricing(provider.pricing.defaults)) return true;
      for (const service of provider.services) {
        const servicePricing = provider.pricing.services?.[service] ?? provider.pricing.defaults;
        if (this._isZeroPricing(servicePricing)) return true;
      }
    }
    return false;
  }

  private _isZeroPricing(pricing: { inputUsdPerMillion: number; outputUsdPerMillion: number; cachedInputUsdPerMillion?: number }): boolean {
    const cachedPrice = pricing.cachedInputUsdPerMillion ?? pricing.inputUsdPerMillion;
    return pricing.inputUsdPerMillion === 0
      && pricing.outputUsdPerMillion === 0
      && cachedPrice === 0;
  }
}

/**
 * Predicate used by `discoverPeers(service)` to filter the enumerated peer
 * list against an optional service hint. Matches case-insensitively against
 * either a provider name (e.g. `openai`) or any service name announced in
 * the peer's signed metadata across all of its providers. Returns true when
 * `service` is empty/whitespace so the caller can skip the filter.
 */
function peerOffersService(peer: PeerInfo, service: string): boolean {
  const needle = service.trim().toLowerCase();
  if (needle.length === 0) return true;
  for (const provider of peer.providers) {
    if (provider.trim().toLowerCase() === needle) return true;
  }
  if (peer.providerPricing) {
    for (const entry of Object.values(peer.providerPricing)) {
      if (!entry.services) continue;
      for (const serviceName of Object.keys(entry.services)) {
        if (serviceName.trim().toLowerCase() === needle) return true;
      }
    }
  }
  return false;
}

/**
 * A provider that failed to initialize is announced as failing from the
 * first announcement, before the model health checker has published anything.
 */
/** @internal Exported for tests. */
export function announcedServiceHealth(provider: Provider): Record<string, ServiceHealth> | undefined {
  if (provider.healthCheckAvailable !== false) return provider.serviceHealth;
  const health = Object.create(null) as Record<string, ServiceHealth>;
  for (const service of provider.services) {
    health[service] = serviceHealthOf(provider.serviceHealth, service) ?? { status: 'failing', reason: 'init_failed' };
  }
  return health;
}
