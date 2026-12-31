// Main facade
export {
  AntseedNode,
  type NodeConfig,
  type NodePaymentsConfig,
  type NodeRelayerConfig,
  type RequestStreamCallbacks,
  type RequestStreamResponseMetadata,
  type BuyerUsageTotals,
  type BuyerUsageChannelPoint,
  type BuyerUsageServicePoint,
  type BuyerChannelSummary,
  type NodeRequestOptions,
  type BuyerIdentitySummary,
  type ResponseAuthEvent,
} from './node.js';
export { DEFAULT_BUYER_IDENTITY, isValidBuyerIdentityName } from './buyer-identity-context.js';
export type { Provider, ProviderRequestCharge, ProviderRequestRefusal, ProviderStreamCallbacks, ServiceHealthStatus, UpstreamAccountStatus } from './interfaces/seller-provider.js';
export { PROVIDER_BUSY_HEADER } from './interfaces/seller-provider.js';
export {
  VIDEO_DOWNLOAD_STREAM_HEADER,
  VIDEO_DOWNLOAD_STREAM_VERSION,
  VIDEO_DOWNLOAD_MAX_BYTES,
  VIDEO_DOWNLOAD_LEGACY_MAX_BYTES,
  VIDEO_DOWNLOAD_HARD_MAX_BYTES,
  VIDEO_DOWNLOAD_MAX_BYTES_HEADER,
  VIDEO_TOO_LARGE_CODE,
  VIDEO_DOWNLOAD_CHUNK_BYTES,
  VIDEO_DOWNLOAD_WINDOW_HEADER,
  VIDEO_DOWNLOAD_DEFAULT_WINDOW,
  MAX_VIDEO_DOWNLOAD_WINDOW,
  parseVideoDownloadWindow,
  parseVideoDownloadMaxBytes,
  resolveBuyerVideoDownloadMaxBytes,
  clampVideoDownloadMaxBytes,
  headerValue,
  isPermanentVideoTooLargeResponse,
  isChannelReserveInFlight,
  ANTSEED_STREAMING_RESPONSE_HEADER,
  ANTSEED_REQUIRE_TEE_HEADER,
} from './types/http.js';
export {
  ModelHealthChecker,
  DEFAULT_HEALTH_CHECK_INTERVAL_MS,
  DEFAULT_HEALTH_CHECK_FAILURE_THRESHOLD,
  DEFAULT_HEALTH_CHECK_PROBE_TIMEOUT_MS,
  LIVE_FAILURE_PROBE_MIN_GAP_MS,
  type ModelHealthCheckerConfig,
  type ModelHealthEvent,
  type ModelHealthTarget,
  type ServiceHealthSnapshot,
  type UpstreamAccountEvent,
} from './health/model-health-checker.js';
export { isUpstreamOutOfCredit } from './health/upstream-credit.js';
export { requestBodyFields, requestBodyService } from './requested-service.js';
export {
  GasHealthMonitor,
  DEFAULT_GAS_CHECK_INTERVAL_MS,
  DEFAULT_MIN_GAS_BALANCE_WEI,
  type GasHealthMonitorConfig,
  type GasHealthEvent,
  type GasHealthSnapshot,
} from './health/gas-health-monitor.js';
export {
  GasAutoRefueler,
  DEFAULT_REFUEL_TRIGGER_WEI,
  DEFAULT_REFUEL_SWAP_USDC_UNITS,
  DEFAULT_REFUEL_MAX_USDC_PER_DAY_UNITS,
  DEFAULT_REFUEL_SLIPPAGE_BPS,
  type GasAutoRefuelConfig,
  type GasRefuelEvent,
  type GasRefuelRecord,
  type GasRefuelSkipReason,
  type GasRefuelSnapshot,
  type GasRefuelSwapper,
} from './health/gas-auto-refuel.js';
export {
  appendSellerEvent,
  readSellerEvents,
  SELLER_EVENTS_FILE,
  SELLER_EVENTS_MAX_BYTES,
  type SellerEvent,
  type SellerEventKind,
  type SellerEventSeverity,
} from './health/seller-events.js';
// Re-exported so CLI callers can format/parse gas balances without depending
// on ethers directly.
export { formatEther, parseEther } from 'ethers';
export type { Router } from './interfaces/buyer-router.js';
export type { RouteRecommendation, RouteCandidate, RouteSelectionContext, RoutingModelsContext } from './interfaces/model-routing-client.js';
export type { RoutingUsageObservation } from './interfaces/model-routing-client.js';
export * from './routing/selection.js';
export {
  ROUTER_ANY_MODEL,
  findRoutingService,
  listRoutingServices,
  routingProtocolForPath,
  routingProtocolOf,
  routingRequestOf,
  routingWireProtocol,
  withinRouterPricing,
  type RouterModelEntry,
  type RouterPricing,
  type RoutingRequestAction,
  type RoutingWireProtocol,
} from '@antseed/protocol/routing';
export * from '@antseed/protocol/irp';
export { isReasoningEffort } from '@antseed/protocol/reasoning';

// Types (re-export everything)
export * from './types/index.js';
export { FlaggedPeers, type PeerFlag } from './flagged-peers.js';
export * from './billing/index.js';
export { canonicalModelKey, preferredModelDisplayName, sameCanonicalModel } from './model-identity.js';
export {
  compareNetworkServiceOfferPrice,
  selectLowestPricedCanonicalOffers,
  selectLowestPricedNetworkServiceOffer,
  speechOfferUsdPerCharacter,
} from './discovery/service-catalog.js';

// Fault attribution — lets consumers tell a dead peer from a broken buyer.
export {
  AntseedRequestError,
  buyerFault,
  peerFault,
  faultAttributionOf,
  faultCodeOf,
  type FaultAttribution,
  type AntseedErrorCode,
} from './errors.js';
export { CHANNEL_RESERVE_IN_FLIGHT_CODE, VIDEO_JOB_HOLD_CODES, type VideoJobHoldCode } from '@antseed/protocol/messages';
export type { UnitBillingComponentV1 } from '@antseed/protocol';
export { adaptPeerFaultErrorResponse, describeFreeTierLimit, FREE_TIER_EXHAUSTED_ERROR_ID, isFreeTierExhaustedResponse, nextFreeTierStakeTier, readFreeTierLimit, VIDEO_PRICE_HEADER, VIDEO_JOB_RETIRED_HEADER, VIDEO_DELIVERED_HEADER, VIDEO_DELIVERY_UNRECORDED } from '@antseed/buyer-core';
export type { FreeTierLimit, FreeTierLimitStakeTier } from '@antseed/buyer-core';
export { reconcileStoredChannels, type ChannelReconcileResult, type LivePaymentSessions } from '@antseed/buyer-core';
// The verifier's output-token checks read a seller's signed answer exactly as the buyer bills it.
export { isRequestFreeByPrice, isRouteFreeByPrice, usageForBilling } from '@antseed/buyer-core';

// Submodule re-exports (commonly used)
export {
  loadOrCreateIdentity,
  identityFromPrivateKeyHex,
  type Identity,
  type IdentityStore,
  FileIdentityStore,
  type FileIdentityStoreOptions,
  hexToBytes,
  bytesToHex,
} from './p2p/identity.js';
export {
  PASSPHRASE_ENV,
  PASSPHRASE_FILE_ENV,
  MIN_PASSPHRASE_LENGTH,
  assertNewIdentityPassphrase,
  deriveScryptKey,
  encryptIdentityKey,
  decryptIdentityKey,
  identityEnvelopeAddress,
  isIdentityEnvelope,
  resolveIdentityPassphrase,
  setIdentityPassphrase,
  identityPassphraseEnv,
  type ScryptParams,
} from './p2p/identity-envelope.js';
export { DHTNode, DEFAULT_DHT_CONFIG } from './discovery/dht-node.js';
export { MAX_SERVICES_PER_PROVIDER, MAX_SERVICE_NAME_LENGTH } from './discovery/metadata-validator.js';
export { OFFICIAL_BOOTSTRAP_NODES, PUBLIC_FALLBACK_BOOTSTRAP_NODES, mergeBootstrapNodes, toBootstrapConfig } from './discovery/bootstrap.js';
export {
  WELL_KNOWN_SERVICE_CATEGORIES,
  WELL_KNOWN_SERVICE_API_PROTOCOLS,
  NATIVE_VIDEO_PROTOCOLS,
  isNativeVideoProtocol,
  AUDIO_SPEECH_PROTOCOLS,
  isAudioSpeechProtocol,
  SERVICE_CAPABILITY_MODALITIES,
  MAX_CAPABILITY_TOKEN_COUNT,
  MAX_CAPABILITY_SUPPORTED_PARAMETERS,
  MAX_CAPABILITY_PARAMETER_LENGTH,
  validateServiceCapabilityFields,
  METADATA_VERSION_HEADER,
  SERVICE_HEALTH_STATUSES,
  SERVICE_HEALTH_REASONS,
  SERVICE_HEALTH_SOURCES,
  isServiceHealthFailing,
  parseProviderServiceHealthMatrix,
  parseServiceHealth,
  providerServiceHealthFor,
  parseProviderServicePerformanceMatrix,
  parseServicePerformance,
  providerServicePerformanceFor,
  SERVICE_PERFORMANCE_WINDOW_MS,
  type ServicePerformance,
  type ServiceHealth,
  type ServiceHealthReason,
  type ServiceHealthSource,
  type ServiceHealthState,
  type DomainVerificationClaim,
  type DomainVerificationMethod,
  type GithubVerificationClaim,
  type ServiceApiProtocol,
  type NativeVideoProtocol,
  type ServiceCapabilities,
  type ServiceCapabilityModality,
  type VideoInputKind,
  type VideoOptions,
  type SpeechOptions,
  type AudioSpeechProtocol,
  SPEECH_METADATA_VERSION,
  VIDEO_OPTION_PRICING_METADATA_VERSION,
  REFERENCE_VIDEO_PRICING_METADATA_VERSION,
  INPUT_IMAGE_PRICING_METADATA_VERSION,
  PROMPT_LIMIT_METADATA_VERSION,
  QUANTIZATION_METADATA_VERSION,
  MAX_CAPABILITY_QUANTIZATION_LENGTH,
  CAPABILITY_QUANTIZATION_PATTERN,
  isServiceQuantization,
  speechVoiceProblem,
  type PeerMetadata,
  type PeerVerifications,
  type ProviderAnnouncement,
} from './discovery/peer-metadata.js';
export {
  DOMAIN_VERIFICATION_TXT_PREFIX,
  DOMAIN_VERIFICATION_TXT_NAME_PREFIX,
  DOMAIN_VERIFICATION_WELL_KNOWN_PATH,
  DOMAIN_VERIFICATION_WELL_KNOWN_TYPE,
  buildDomainVerificationTxtValue,
  buildDomainVerificationWellKnownProof,
  domainVerificationMethods,
  verifyDomainVerificationClaim,
  verifyPeerMetadataDomains,
  type DomainVerificationAttemptResult,
  type DomainVerificationOptions,
  type DomainVerificationResult,
} from './discovery/domain-verification.js';
export {
  GITHUB_VERIFICATION_PROOF_FILE,
  GITHUB_VERIFICATION_PROOF_TYPE,
  buildGithubVerificationProof,
  buildGithubVerificationProofUrl,
  verifyGithubVerificationClaim,
  verifyPeerMetadataGithub,
  type GithubVerificationOptions,
  type GithubVerificationResult,
} from './discovery/github-verification.js';
export {
  collectPeerVerificationLinks,
  isGithubName,
  isGithubRepository,
  type PeerVerificationLink,
} from './discovery/verification-links.js';
export { MetadataServer, type MetadataServerConfig } from './discovery/metadata-server.js';
export { parseVerifierCapabilities, normalizeAdvertisedVerifierIds, advertisesTeeSupport } from './discovery/verifier-capabilities.js';
export { parsePublicAddress, formatPublicAddress, unwrapBracketedHost, MAX_PUBLIC_ADDRESS_LENGTH, type ParsedPublicAddress } from './discovery/public-address.js';
export {
  BlockedAddressError,
  isBlockedHost,
  isForbiddenIp,
  isPrivateDiscoveryNetwork,
  assertPublicDialAddress,
  createGuardedLookup,
  guardedLookup,
  selectDialLookup,
  type DialAddressLookup,
} from './discovery/address-guard.js';
export { sanitizePeerDisplayName } from './discovery/display-name.js';
export {
  SELLER_SELF_HEALTH_FAILING_CODE,
  SELF_HEALTH_ERROR_STATUS,
  buildSelfHealthErrorResponse,
  describeServiceHealth,
  VIDEO_DOWNLOAD_BUSY_CODE,
} from './health/self-health-error.js';
export {
  buildNetworkServiceOffers,
  withServiceCatalogMemo,
  inferServiceProtocol,
  resolveServiceProtocol,
  serviceOfferType,
  type BuildNetworkServiceOffersOptions,
  type CatalogServiceCapabilities,
  type CatalogServiceProtocol,
  type NetworkServiceCatalogPeer,
  type NetworkServiceOffer,
} from './discovery/service-catalog.js';
export { runMigrations, type Migration } from './storage/migrate.js';
export { MeteringStorage } from './metering/storage.js';
export { ResourceOwnershipStore } from './resources/resource-ownership-store.js';
export type { FreeTierConsumption } from './metering/storage.js';
export { BalanceManager } from './payments/balance-manager.js';
export {
  announcedPrice,
  announcedServicePricing,
  computeCostUsdc,
  estimateTokensFromBytes,
  estimateTokensFromBytesSampled,
  estimateTokensFromText,
  type ServicePricing,
} from './payments/pricing.js';
export { DepositsClient, type DepositsClientConfig, type BuyerBalanceInfo } from './payments/evm/deposits-client.js';
export {
  DepositRelayClient,
  type DepositRelayClientConfig,
  type SweepParams,
  type SweepProfitEstimate,
  type SweepEventConfirmation,
} from './payments/evm/deposit-relay-client.js';
export {
  UsdcAuthorizationClient,
  type UsdcAuthorizationClientConfig,
  type TransferAuthorizationParams,
} from './payments/evm/usdc-authorization-client.js';
export { DepositRelayer, type DepositRelayerConfig, type SweepHandleResult, type SweepRelayFailure } from './payments/deposit-relayer.js';
export { ChannelsClient, type ChannelsClientConfig, type ChannelInfo, type AgentStats } from './payments/evm/channels-client.js';
export {
  FreeUsageClient,
  type FreeUsageClientConfig,
  type FreeUsageChannelInfo,
  type FreeUsageAgentStats,
} from './payments/evm/free-usage-client.js';
export { IdentityClient, type IdentityClientConfig } from './payments/evm/identity-client.js';
export { StakingClient, type StakingClientConfig } from './payments/evm/staking-client.js';
export { UsdcEthSwapClient, usdcEthSwapDeployment, type UsdcEthSwapClientConfig } from './payments/evm/usdc-eth-swap-client.js';
export { EmissionsClient, type EmissionsClientConfig, type EmissionsEpochParams } from './payments/evm/emissions-client.js';
export { RegistryClient, type RegistryClientConfig } from './payments/evm/registry-client.js';
export { UsageAccountingClient, type UsageAccountingClientConfig } from './payments/evm/usage-accounting-client.js';
export { UsageRewardsClient, type UsageRewardsClientConfig } from './payments/evm/usage-rewards-client.js';
export { SellerPoolsClient, estimateEarlyExit, positionState, projectedEarlyExitSlashBps, type SellerPoolsClientConfig, type SellerPoolPosition, type EarlyExitEstimate, type SellerPoolConfig, type PositionPowerSegment, type PositionState } from './payments/evm/seller-pools-client.js';
export { SellerPoolsRewardsClient, type SellerPoolsRewardsClientConfig } from './payments/evm/seller-pools-rewards-client.js';
export { SellerRegistryClient, SellerRegistrationVerificationError, type SellerRegistryClientConfig } from './payments/evm/seller-registry-client.js';
export { pendingEpochRewards, claimEpochRewards, claimBuyerEpochRewards, previewPoolRewards, claimPoolRewards, type RewardTransactionRecorder } from './payments/reward-claims.js';
export { PositionInitClient, type PositionInitClientConfig } from './payments/evm/position-init-client.js';
export { EmissionsGateClient, GATE_MINTERS, gateMinterId, type EmissionsGateClientConfig, type GateMinter } from './payments/evm/emissions-gate-client.js';
export { WashTradingRegistryClient, validateSellerProofArtifact, sellerProofId, type WashTradingRegistryClientConfig, type WashTradingSellerStatus, type WashTradingProofStatus, type WashTradingRegistryConfig, type SellerProofArtifact, type SellerProofSubmissionStep, type BlockAuthenticationChunk, type BlockReference } from './payments/evm/wash-trading-registry-client.js';
export { PointsPolicyRegistryClient, type PointsPolicyRegistryClientConfig } from './payments/evm/points-policy-registry-client.js';
export { SellerRewardsPoolClient, type SellerRewardsPoolClientConfig } from './payments/evm/seller-rewards-pool-client.js';
export {
  ContractStackMismatchError,
  legacyEpochs,
  newEpochs,
  resolveContractStack,
  resolveLegacyContractAddresses,
  type ContractStackAddresses,
  type ContractStackMode,
  type ContractStackResolution,
  type ContractStackRpcOptions,
} from './payments/contract-stack.js';
export { RpcHealthMonitor, probeRpcEndpoint } from './payments/rpc-health.js';
export type { RpcHealthState, RpcHealthStatus, RpcHealthMonitorOptions } from './payments/rpc-health.js';
export { ANTSTokenClient, type ANTSTokenClientConfig } from './payments/evm/ants-token-client.js';
export {
  StatsClient,
  type StatsClientConfig,
  type DecodedMetadataRecorded,
} from './payments/evm/stats-client.js';
export { signData, verifySignature, signUtf8, verifyUtf8 } from './p2p/identity.js';
export {
  getDebugFilters,
  isContentFreeLogging,
  shouldEmitDebugLine,
} from './utils/debug.js';
export { exposedResponseHeaders, isExposedResponseHeader } from './utils/response-headers.js';
export { sameNameCapabilitiesKey, sameNameServiceKey } from './seller-request-handler.js';
export { withFileLock, type FileLockOptions } from './utils/file-lock.js';
export {
  isBrowserContextHeader,
  isIpLiteralHost,
  isLocalOrigin,
  isLoopbackHost,
  nonLocalRequestReason,
} from './utils/local-request-guard.js';
export {
  signSpendingAuth,
  signReserveAuth,
  signFreeUsageOpen,
  signFreeUsageAuth,
  signSetOperator,
  buildReceiveAuthorization,
  makeChannelsDomain,
  makeDepositsDomain,
  makeFreeUsageDomain,
  makeUsdcDomain,
  SPENDING_AUTH_TYPES,
  RESERVE_AUTH_TYPES,
  FREE_USAGE_OPEN_TYPES,
  FREE_USAGE_AUTH_TYPES,
  SET_OPERATOR_TYPES,
  RECEIVE_WITH_AUTHORIZATION_TYPES,
  computeMetadataHash,
  encodeMetadata,
  decodeSpendingAuthMetadata,
  computeFreeUsageMetadataHash,
  encodeFreeUsageMetadata,
  getServiceMetadataId,
  computeChannelId,
  computeFreeUsageChannelId,
  FREE_USAGE_CHANNEL_DOMAIN,
  ZERO_METADATA,
  ZERO_METADATA_HASH,
  ZERO_FREE_USAGE_METADATA,
  ZERO_FREE_USAGE_METADATA_HASH,
} from './payments/evm/signatures.js';
export type {
  SpendingAuthMessage,
  ReserveAuthMessage,
  SetOperatorMessage,
  FreeUsageOpenMessage,
  FreeUsageAuthMessage,
  ReceiveAuthorizationMessage,
  SignedReceiveAuthorization,
  SpendingAuthMetadata,
  SpendingAuthServiceMetadata,
  FreeUsageMetadata,
  FreeUsageServiceMetadata,
} from './payments/evm/signatures.js';
export { NatTraversal, type NatMapping, type NatTraversalResult } from './p2p/nat-traversal.js';
export { BuyerPaymentManager } from './payments/buyer-payment-manager.js';
export type { BuyerSpendEvent, BuyerSpendListener } from './payments/buyer-payment-manager.js';
export type { BuyerPaymentConfig } from './payments/buyer-payment-manager.js';
export { BuyerFreeUsageManager } from './payments/buyer-free-usage-manager.js';
export type { BuyerFreeUsageConfig } from './payments/buyer-free-usage-manager.js';
export { SellerFreeUsageManager } from './payments/seller-free-usage-manager.js';
export type { SellerFreeUsageConfig } from './payments/seller-free-usage-manager.js';
export { SellerFreeTierLimiter, DEFAULT_FREE_TIER_WINDOW_MS, FREE_TIER_MOVED_CONVERSATIONS_MODES, normalizeRemoteIp } from './payments/seller-free-tier-limiter.js';
export type { SellerFreeTierConfig, SellerFreeTierProgramConfig, FreeTierDecision, FreeTierMovedConversationsMode } from './payments/seller-free-tier-limiter.js';
export { SellerBuyerLimiter } from './payments/seller-buyer-limiter.js';
export type { SellerBuyerLimitsConfig, SellerNewBuyerLimitsConfig } from './payments/seller-buyer-limiter.js';
export {
  DEFAULT_FREE_TIER_STAKE_TIERS,
  FREE_TIER_EPOCHS_PER_YEAR,
  MAX_FREE_TIER_STAKE_TIERS,
  encodeFreeTierCapabilities,
  freeTierServiceScope,
  parseServiceFreeTierProgram,
  freeTierProgramForService,
  isPricedService,
  FREE_TIER_SERVED_HEADER,
  FREE_TIER_SERVED_COVERED,
  freeTierStakeTierForPower,
  normalizeFreeTierProgram,
  parseFreeTierProgram,
  powerToAntsEpochs,
  validateFreeTierStakeTiers,
} from './payments/free-tier-program.js';
export type { FreeTierBaseLimits, FreeTierProgram, FreeTierStakeTier } from './payments/free-tier-program.js';
export {
  DEFAULT_FREE_TIER_DELEGATION_DAYS,
  FREE_TIER_DELEGATIONS_HEADER,
  FREE_TIER_DELEGATION_CODE_PREFIX,
  FREE_TIER_DELEGATION_TYPES,
  MAX_FREE_TIER_DELEGATIONS,
  acceptFreeTierDelegationCode,
  decodeFreeTierDelegationCode,
  decodeFreeTierDelegationsHeader,
  encodeFreeTierDelegationCode,
  encodeFreeTierDelegationsHeader,
  freeTierDelegationMessage,
  isFreeTierDelegationSigned,
  makeFreeTierDelegationDomain,
  verifyFreeTierDelegations,
  withFreeTierDelegation,
} from './payments/free-tier-delegation.js';
export type { FreeTierDelegation, VerifiedFreeTierDelegation } from './payments/free-tier-delegation.js';
export { FreeTierStakeResolver, MAX_FREE_TIER_COUNTED_POSITIONS } from './payments/free-tier-stake-resolver.js';
export type { FreeTierStakePosition, FreeTierStakeReader, FreeTierStakeResolverOptions, FreeTierStakeStanding } from './payments/free-tier-stake-resolver.js';
export { SellerPaymentManager } from './payments/seller-payment-manager.js';
export type { SellerPaymentConfig, ReserveFailure } from './payments/seller-payment-manager.js';
export { ChannelStore } from './payments/channel-store.js';
export type { StoredChannel, StoredReceipt } from './payments/channel-store.js';
export { getChainConfig, resolveChainConfig, DEFAULT_CHAIN_ID, CHAIN_CONFIGS } from './payments/chain-config.js';
export { COLONY_POOL_RUNTIME_CODE_HASHES } from './payments/generated-contract-addresses.js';
export type { ChainConfig, RecognizedUsageDeployment, UsdcEthSwapDeployment } from './payments/chain-config.js';
export { formatUsdc, parseUsdc } from './payments/usdc-utils.js';
export { ProxyMux } from './proxy/proxy-mux.js';
export { encodeHttpRequest, encodeHttpResponse, decodeHttpRequest, decodeHttpResponse } from './proxy/request-codec.js';
export { SweepMux, type SweepMessageHandler } from './p2p/sweep-mux.js';
export { encodeSweepRequest, decodeSweepRequest, encodeSweepReceipt, decodeSweepReceipt, encodeTransferRequest, decodeTransferRequest, MAX_TRANSFER_SIGNATURE_BYTES } from './p2p/sweep-codec.js';
export {
  VerificationMux,
  VerificationSampler,
  VerificationStorage,
  createResponseAuthPayload,
  encodeResponseAuthSigningPayload,
  verifyResponseAuth,
  hashRequest,
  hashResponse,
  type ResponseAuthSampleInput,
  type StoredResponseAuth,
  type StoredVerificationSample,
  type VerificationSampleConfig,
} from './verification/index.js';
export { resolveProvider } from './proxy/provider-detection.js';
export {
  detectRequestServiceApiProtocol,
  createStreamingAdapter,
  errorEventStreamAsJson,
  inferProviderDefaultServiceApiProtocols,
  renderRequestBodyAsOpenAIChat,
  selectTargetProtocolForRequest,
  transformRequest,
  transformResponse,
  type TargetProtocolSelection,
  type ServiceApiRequestTransformOptions,
  type ServiceApiRequestTransformResult,
  type ServiceApiResponseTransformOptions,
  type ServiceApiStreamTransformOptions,
  type StreamingResponseAdapter,
} from './proxy/service-api-adapter.js';
export { DefaultRouter, type DefaultRouterConfig } from './routing/default-router.js';
export {
  DEFAULT_MODEL_ROUTING_PREFERENCES,
  chooseBestModelRoute,
  isModelRouteCoolingDown,
  isModelRouteEligible,
  isModelRoutePeerAllowed,
  modelRouteReputationScore,
  modelRouteTotalPrice,
  rankModelRoutes,
  scoreModelRoute,
  type ModelRouteCandidate,
  type ModelRouteRankingOptions,
  type ModelRoutingPreferences,
  type ScoredModelRoute,
} from './routing/model-route-ranking.js';
export {
  SellerHealthBook,
  orderAdaptiveRoutes,
  scoreAdaptiveRoute,
  successProbability,
  adaptiveFirstTokenTimeoutMs,
  sellerHealthKey,
  reportedSuccessPrior,
  MIN_REPORTED_REQUESTS,
  DEFAULT_TIME_VALUE_USD_PER_SECOND,
  SELLER_HEALTH_HALF_LIFE_MS,
  type SellerHealthStats,
  type SellerSuccessTiming,
  type SellerSuccessSample,
  type RouteRequestShape,
  type AdaptiveRouteInput,
  type AdaptiveRouteScore,
  type AdaptiveOrder,
  type ReportedPerformance,
} from './routing/seller-health.js';

export type { AntseedPlugin, AntseedProviderPlugin, AntseedRouterPlugin, AntseedVerifierPlugin, Prover, VerifyContext, VerifyResult, ClaimResult, SellerRequest, SellerResponse, PluginConfigKey, ConfigField } from './interfaces/plugin.js'
export { ANTSEED_ATTEST_PATH, ANTSEED_CHANNEL_BINDING_HEADER, ANTSEED_PROVIDER_CONTROL_PATH } from './interfaces/plugin.js'

// Reputation
export { UptimeTracker } from './reputation/uptime-tracker.js';
export {
  computeTrustScore, historyCurve, trustScore, shareCurve, SHARE_CURVE_RANGE,
  TRUST_FULL_SHARE_BPS, TRUST_HISTORY_CHANNEL_TARGET, TRUST_HISTORY_VOLUME_USDC_MICROS_TARGET, TRUST_IDENTITY_BONUS, TRUST_WEIGHTS, TRUST_FREE_MODELS_BONUS,
  type TrustBreakdown,
} from './reputation/trust-score.js';
export {
  IdentityHistoryCollector, scoreIdentityHistory,
  IDENTITY_HISTORY_VERSION, IDENTITY_HISTORY_TTL_MS, IDENTITY_GITHUB_MAX_POINTS, IDENTITY_DOMAIN_MAX_POINTS,
  type IdentityHistoryEvidence, type IdentityHistory, type IdentityScore,
} from './reputation/identity-history.js';
export { TrustSignalsClient, type TrustSignals, type TrustSignalsAddresses, type TrustSignalsRead } from './payments/evm/trust-signals-client.js';
export {
  DIFF_VERIFICATION_REPUTATION_MULTIPLIER,
  MAX_CLOCK_AHEAD_MS,
  MISSING_CACHED_INPUT_PRICE_REPUTATION_MULTIPLIER,
  VERIFICATION_STATUS_STALE_MAX_MS,
  compareEffectiveModelReputation,
  rotateEqualReputationHead,
  effectiveModelReputationScore,
  hasLiveDiffVerdict,
  hasLiveSameVerdict,
  isLiveVerificationRead,
  liveVerificationVerdict,
  normalizedModelReputationScore,
  verificationServiceKey,
  type ModelReputationSource,
  type VerificationDiffSource,
} from './reputation/model-reputation.js';
export { advertisedVerificationKeys, atMostNeutral, countingStatus, liveVerdicts, mergeVerdictReads, verdictReadsOf, type AgentVerdicts } from './reputation/agent-verdicts.js';
export { CHAIN_READ_FIELDS, VERDICT_FIELDS } from './reputation/evidence-fields.js';
export {
  HYDRATED_READ_ORDER, copyPeerReadOrder, getPeerReadOrder, getVerdictOrder, isOrderAtLeastAsNew,
  latestReadSeq, nextReadSeq, proofSeqOf, replacesKnownRead, serviceSeqOf, setPeerReadOrder, setVerdictOrder,
  type PeerReadOrder, type ProofReadOrder, type ReadSeq, type VerdictReadOrder,
} from './reputation/read-order.js';
export { verificationServiceUrl } from './reputation/model-verification-links.js';
export {
  VERIFICATION_POINTS_BPS,
  VERIFICATION_POINTS_MAX_BONUS_BPS,
  verificationPointsMultiplierBps,
  type VerificationPointsRates,
} from './reputation/verification-points.js';
export {
  buildSybilContext,
  computeOnChainSybilRisk,
  SYBIL_WEIGHT_SUBFLOOR_TICKET,
  SYBIL_WEIGHT_BURN_RATE,
  SYBIL_WEIGHT_NARROW_CUSTOM,
  SYBIL_WEIGHT_YOUNG_HIGH_VOL,
  SYBIL_SUBFLOOR_TICKET_USDC,
  SYBIL_SUBFLOOR_MIN_CHANNELS,
  SYBIL_BURN_RATE_THRESHOLD,
  SYBIL_BURN_RATE_SATURATION,
  SYBIL_YOUNG_MAX_DAYS,
  SYBIL_YOUNG_CHANNEL_FLOOR,
  SYBIL_YOUNG_CHANNEL_SATURATION,
  SYBIL_ADVERTISED_CHEAP_INPUT_USD_PER_MILLION,
  type SybilContext,
  type SybilRiskResult,
  type SybilFlag,
} from './reputation/sybil-risk.js';
export type { UptimeWindow, PeerUptimeRecord } from './reputation/uptime-tracker.js';
export { ReportManager } from './reputation/report-manager.js';
export type { PeerReport, ReportReason, ReportEvidence, ReportStatus } from './types/report.js';
export { RatingManager } from './reputation/rating-manager.js';
export type { PeerRating, RatingDimension, AggregateRating } from './types/rating.js';

// Plugin config & loading
export { encryptValue, decryptValue, deriveMachineKey, generateSalt } from './config/encryption.js'
export {
  loadPluginConfig,
  savePluginConfig,
  addInstance,
  removeInstance,
  getInstance,
  getInstances,
  updateInstanceConfig,
} from './config/plugin-config-manager.js'
export {
  loadPluginModule,
  loadAllPlugins,
  type LoadedProvider,
  type LoadedRouter,
} from './config/plugin-loader.js'
export { nextRotationOffset, rotateHead, tiedSellerSignature } from './routing/rotation.js'
export { PARENT_PID_ENV, STOP_ON_STDIN_CLOSE_ENV, portInUse } from './gateway-process.js'
