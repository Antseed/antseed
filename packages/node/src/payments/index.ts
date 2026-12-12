// Payment types
export type {
  PaymentMethod,
  ChainId,
  WalletInfo,
  TransactionType,
  Transaction,
  PaymentConfig,
  CryptoPaymentConfig,
} from './types.js';

// Balance tracking (local transaction history)
export { BalanceManager } from './balance-manager.js';
export type { UnifiedBalance } from './balance-manager.js';

// Base EVM client
export { BaseEvmClient, ReceiptWaitTimeoutError, withUrlCredentials } from './evm/base-evm-client.js';

// Deposits client (buyer deposits + seller payouts)
export { DepositsClient } from './evm/deposits-client.js';
export type { DepositsClientConfig, BuyerBalanceInfo, BuyerAccountInfo } from './evm/deposits-client.js';

// Channels client (reserve, settle, timeout)
export { ChannelsClient } from './evm/channels-client.js';
export type { ChannelsClientConfig, ChannelInfo, AgentStats, CloseRequestedEvent } from './evm/channels-client.js';

// Free usage client (zero-price signed usage)
export { FreeUsageClient } from './evm/free-usage-client.js';
export type { FreeUsageClientConfig, FreeUsageChannelInfo, FreeUsageAgentStats } from './evm/free-usage-client.js';

// Identity client (ERC-8004 IdentityRegistry)
export { IdentityClient } from './evm/identity-client.js';
export type { IdentityClientConfig } from './evm/identity-client.js';

// Staking client (seller staking, token rate, slashing)
export { StakingClient } from './evm/staking-client.js';
export type { StakingClientConfig } from './evm/staking-client.js';

// USDC → ETH swaps for seller gas refuels (Base mainnet, Uniswap v3)
export { UsdcEthSwapClient, usdcEthSwapDeployment } from './evm/usdc-eth-swap-client.js';
export type { UsdcEthSwapClientConfig } from './evm/usdc-eth-swap-client.js';

// Verifier network client
export {
  VerifierClient,
  serviceHash,
  modelHash,
  sortServiceResults,
  verifierVerdict,
  VERIFIER_VERDICT,
  MAX_RESULTS_PER_MODEL_AUDIT,
  MAX_AUDITOR_PROFILE_NAME_BYTES,
  MAX_AUDITOR_PROFILE_URI_BYTES,
  VERIFICATION_REWARDS_OFF,
  validateAuditorProfile,
} from './evm/verifier-client.js';
export { VerificationResultsClient, VERIFICATION_RESULTS_ABI } from './evm/verification-results-client.js';
export type { VerificationResultsClientConfig, AuditRewardSettings } from './evm/verification-results-client.js';
// Seller activity audits (store, state audits, quorum audits)
export {
  ActivityAuditsClient,
  ACTIVITY_STORE_ABI,
  ACTIVITY_STATE_AUDITS_ABI,
  ACTIVITY_QUORUM_AUDITS_ABI,
  ACTIVITY_VERDICT,
  ACTIVITY_AUDIT_KIND,
  ACTIVITY_STATE_RULE,
  ACTIVITY_PROBE_TAG,
  MAX_ACTIVITY_EVIDENCE_URI_BYTES,
  ACTIVITY_MAX_MODULES,
  PROBE_CHANNEL_SETTLED_STATUS,
  activityProbeMessageHash,
  activityVerdictName,
  decodeProbeProof,
  encodeProbeProof,
  isValidActivityEvidenceUri,
  observationArgs,
  stagedSubmissionId,
} from './evm/activity-audits-client.js';
export type {
  ActivityAuditsClientConfig,
  ActivityModuleConfig,
  ActivityObservationEvent,
  ActivityStateRule,
  ActivityStoredVerdict,
  ActivityVerdict,
  ActivityVerdictName,
  ActivityVerdictRecordedEvent,
  CaptiveParams,
  EstablishedParams,
  QuorumParams,
  QuorumProgress,
  StateAuditSubmission,
  SubmitObservationInput,
} from './evm/activity-audits-client.js';
// The verifier's tokenizer pre-check: which probe text counts are compared on, and the input tokens a seller signed
export { isSafeProbe, PROBE_GUARD_RANGES } from './evm/tokenizer-probe-guard.js';
export { promptTokensOfBody } from './evm/tokenizer-usage.js';
export { responseBodyInputUsage, signedResponseInputUsage } from './evm/tokenizer-signed-usage.js';
export type { SignedInputUsage } from './evm/tokenizer-signed-usage.js';
export {
  DEFAULT_LOG_QUERY_CHUNK_BLOCKS,
  queryInBlockChunks,
  resolveScanFromBlock,
} from './evm/block-range.js';
export type { BlockRangeOptions } from './evm/block-range.js';
export type {
  VerifierClientConfig,
  ServiceResultInput,
  SubmitModelAuditInput,
  ServiceAuditedEvent,
  ModelAuditedEvent,
  AuditorSetEvent,
  AuditorCredits,
  AuditorProfile,
  RequiredReports,
  VerifierServiceStatus,
  VerifierVerdict,
  VerifierVerdictName,
} from './evm/verifier-client.js';

export {
  signSpendingAuth,
  signReserveAuth,
  signFreeUsageOpen,
  signFreeUsageAuth,
  signSetOperator,
  makeChannelsDomain,
  makeDepositsDomain,
  makeFreeUsageDomain,
  SPENDING_AUTH_TYPES,
  RESERVE_AUTH_TYPES,
  FREE_USAGE_OPEN_TYPES,
  FREE_USAGE_AUTH_TYPES,
  SET_OPERATOR_TYPES,
  computeMetadataHash,
  encodeMetadata,
  decodeSpendingAuthMetadata,
  computeFreeUsageMetadataHash,
  encodeFreeUsageMetadata,
  getServiceMetadataId,
  METADATA_VERSION,
  FREE_USAGE_METADATA_VERSION,
  computeChannelId,
  computeFreeUsageChannelId,
  FREE_USAGE_CHANNEL_DOMAIN,
  ZERO_METADATA,
  ZERO_METADATA_HASH,
  ZERO_FREE_USAGE_METADATA,
  ZERO_FREE_USAGE_METADATA_HASH,
} from './evm/signatures.js';
export type {
  SpendingAuthMessage,
  ReserveAuthMessage,
  SetOperatorMessage,
  FreeUsageOpenMessage,
  FreeUsageAuthMessage,
  SpendingAuthMetadata,
  SpendingAuthServiceMetadata,
  FreeUsageMetadata,
  FreeUsageServiceMetadata,
} from './evm/signatures.js';

// ANTS token
export { ANTSTokenClient } from './evm/ants-token-client.js';
export type { ANTSTokenClientConfig } from './evm/ants-token-client.js';

// Emissions
export { EmissionsClient, PENDING_EMISSIONS_ABI } from './evm/emissions-client.js';
export { COLONY_POOL_ABI, ColonyPoolClient, MAX_EPOCHS_PER_CLAIM, encodeWorkerPayoutLink, epochBatches, parseWorkerPayoutLink } from './evm/colony-pool-client.js';
export type { ColonyPoolClientConfig, PoolTailAuth, WorkerPayoutAuthorization } from './evm/colony-pool-client.js';
export type { EmissionsClientConfig, EmissionsEpochParams } from './evm/emissions-client.js';
export { RegistryClient } from './evm/registry-client.js';
export type { RegistryClientConfig } from './evm/registry-client.js';
export { UsageAccountingClient } from './evm/usage-accounting-client.js';
export type { UsageAccountingClientConfig, UsagePoints, UsageTotals, UsagePointsAccruedEvent } from './evm/usage-accounting-client.js';
export { UsageRewardsClient } from './evm/usage-rewards-client.js';
export type { UsageRewardsClientConfig, DynamicUsageConfig } from './evm/usage-rewards-client.js';
export { SellerPoolsClient, estimateEarlyExit, positionState, projectedEarlyExitSlashBps } from './evm/seller-pools-client.js';
export type { SellerPoolsClientConfig, SellerPoolPosition, EarlyExitEstimate, SellerPoolConfig, PositionPowerSegment, PositionState } from './evm/seller-pools-client.js';
export { SellerPoolsRewardsClient } from './evm/seller-pools-rewards-client.js';
export type { SellerPoolsRewardsClientConfig, DynamicStakerConfig } from './evm/seller-pools-rewards-client.js';
export { SellerRegistryClient, SellerRegistrationVerificationError } from './evm/seller-registry-client.js';
export type { SellerRegistryClientConfig } from './evm/seller-registry-client.js';
export { pendingEpochRewards, claimEpochRewards, claimBuyerEpochRewards, previewPoolRewards, claimPoolRewards } from './reward-claims.js';
export type { RewardTransactionRecorder } from './reward-claims.js';
export { PositionInitClient } from './evm/position-init-client.js';
export type { PositionInitClientConfig } from './evm/position-init-client.js';
export { EmissionsGateClient, GATE_MINTERS, gateMinterId } from './evm/emissions-gate-client.js';
export type { EmissionsGateClientConfig, GateMinter } from './evm/emissions-gate-client.js';
export { WashTradingRegistryClient, validateSellerProofArtifact, sellerProofId } from './evm/wash-trading-registry-client.js';
export type {
  WashTradingRegistryClientConfig, WashTradingSellerStatus, WashTradingProofStatus, WashTradingRegistryConfig,
  BlockReference, BlockAuthenticationChunk, SellerProofArtifact, SellerProofSubmissionStep,
} from './evm/wash-trading-registry-client.js';
export { PointsPolicyRegistryClient } from './evm/points-policy-registry-client.js';
export type { PointsPolicyRegistryClientConfig } from './evm/points-policy-registry-client.js';
export { SellerRewardsPoolClient } from './evm/seller-rewards-pool-client.js';
export type { SellerRewardsPoolClientConfig } from './evm/seller-rewards-pool-client.js';
export { multicallRead, MULTICALL3_ADDRESS, MULTICALL3_AGGREGATE3 } from './evm/multicall.js';
export type { MulticallRequest } from './evm/multicall.js';
export {
  ContractStackMismatchError,
  legacyEpochs,
  newEpochs,
  resolveContractStack,
  resolveLegacyContractAddresses,
} from './contract-stack.js';
export type {
  ContractStackAddresses,
  ContractStackMode,
  ContractStackResolution,
  ContractStackRpcOptions,
} from './contract-stack.js';

// Channel persistence
export { ChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS } from './channel-store.js';
export type { ChannelKind, ChannelRole, ChannelStatus, StoredChannel, StoredReceipt } from './channel-store.js';

// Buyer payment manager
export { BuyerPaymentManager } from './buyer-payment-manager.js';
export type { BuyerPaymentConfig, PerRequestAuthResult } from './buyer-payment-manager.js';

// Free usage managers
export { BuyerFreeUsageManager } from './buyer-free-usage-manager.js';
export type { BuyerFreeUsageConfig } from './buyer-free-usage-manager.js';
export { SellerFreeUsageManager } from './seller-free-usage-manager.js';
export type { SellerFreeUsageConfig } from './seller-free-usage-manager.js';
export { SellerFreeTierLimiter, DEFAULT_FREE_TIER_WINDOW_MS, FREE_TIER_MOVED_CONVERSATIONS_MODES, normalizeRemoteIp } from './seller-free-tier-limiter.js';
export type { SellerFreeTierConfig, SellerFreeTierProgramConfig, FreeTierDecision, FreeTierMovedConversationsMode } from './seller-free-tier-limiter.js';
export { SellerBuyerLimiter } from './seller-buyer-limiter.js';
export type { SellerBuyerLimitsConfig, SellerNewBuyerLimitsConfig } from './seller-buyer-limiter.js';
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
} from './free-tier-program.js';
export type { FreeTierBaseLimits, FreeTierProgram, FreeTierStakeTier } from './free-tier-program.js';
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
} from './free-tier-delegation.js';
export type { FreeTierDelegation, VerifiedFreeTierDelegation } from './free-tier-delegation.js';
export { FreeTierStakeResolver, MAX_FREE_TIER_COUNTED_POSITIONS } from './free-tier-stake-resolver.js';
export type { FreeTierStakePosition, FreeTierStakeReader, FreeTierStakeResolverOptions, FreeTierStakeStanding } from './free-tier-stake-resolver.js';

// Buyer payment negotiator (402 handling, SpendingAuth flow, cost tracking)
export { BuyerPaymentNegotiator } from './buyer-payment-negotiator.js';
export type { BuyerNegotiatorConfig, Handle402Result, NegotiationEmitter } from './buyer-payment-negotiator.js';

// Seller payment manager
export { SellerPaymentManager, DEFAULT_MIN_SETTLE_DELTA_STR } from './seller-payment-manager.js';
export type { SellerPaymentConfig, ReserveFailure } from './seller-payment-manager.js';

// Pricing utilities
export {
  computeCostUsdc,
  estimateCostFromBytes,
  estimateTokensFromBytes,
  estimateTokensFromBytesSampled,
  isFreeUnitBillingModel,
  validateUnitBillingModelV1,
} from './pricing.js';
export type { ServicePricing } from './pricing.js';

// Readiness checks
export { checkSellerReadiness, checkBuyerReadiness } from './readiness.js';
export type { ReadinessCheck } from './readiness.js';

// Chain RPC reachability (background monitor with retry)
export { RpcHealthMonitor, probeRpcEndpoint } from './rpc-health.js';
export type { RpcHealthState, RpcHealthStatus, RpcHealthMonitorOptions } from './rpc-health.js';
export { redactRpcUrls, replaceHttpUrls } from './rpc-error-log.js';
