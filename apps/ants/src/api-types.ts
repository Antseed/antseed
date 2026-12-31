/**
 * Wire contract between the ANTS dashboard server and its web client. Every
 * on-chain amount is a decimal string in base units (ANTS: 18 decimals, USDC:
 * 6 decimals) so the JSON survives without bigint support. The same shapes
 * are printed by the CLI's `--json` flags.
 */

export type ProtocolPhase = 'legacy' | 'deployed' | 'active';

export interface DisplaySource {
  source: 'indexer' | 'chain';
  indexedBlock?: number;
  indexedAt?: number;
  error?: string;
}

export interface EpochInfo {
  current: number;
  /** First recognized-usage epoch (gate `effectiveEpoch`), null before the stack is deployed. */
  effective: number | null;
  genesis: number;
  epochDuration: number;
  nextBoundaryAt: number;
  secondsToBoundary: number;
}

export interface WalletSummary {
  address: string;
  ants: string;
  eth: string;
  signingWalletEth?: string;
  transfersEnabled: boolean;
  whitelisted: boolean;
  canTransfer: boolean;
  totalActiveStake: string;
  positionCount: number;
  agentId: number;
  sellerBound: boolean;
}

export interface NetworkSummary {
  totalActiveStake: string;
  totalPowerWeight: string;
  epochEmission: string;
  stakerBudget: string;
  usageBuyerBudget: string;
  usageSellerBudget: string;
  antsTotalSupply: string;
  antsMaxSupply: string;
}

export interface OverviewView {
  networkSource?: DisplaySource;
  phase: ProtocolPhase;
  chainId: string;
  evmChainId: number;
  rpcUrl: string;
  addresses: Record<string, string>;
  epoch: EpochInfo;
  wallet: WalletSummary;
  network: NetworkSummary | null;
  notices: string[];
}

export type PositionState = 'pending' | 'active' | 'matured' | 'closed' | 'withdrawn';

export interface PositionView {
  id: number;
  /** Why a closed position closed and what replaced it (indexer-sourced rows only). */
  closedBy?: 'split' | 'merge' | 'move' | 'withdraw' | null;
  replacementIds?: number[];
  agentId: number;
  owner: string;
  amount: string;
  weightAmount: string;
  stakeStartEpoch: number;
  stakeEndEpoch: number;
  /**
   * Lock start the pool uses for merges and the early-exit burn. For split, merged
   * and moved positions it is inherited from the originals, so it can precede
   * `stakeStartEpoch`; disabling max lock resets it. Null or absent when unknown.
   */
  normalStartEpoch?: number | null;
  closedAtEpoch: number;
  withdrawn: boolean;
  state: PositionState;
  withdrawableEpoch: number;
  changePending: boolean;
  maxLocked: boolean;
  /** Max-lock state from the next epoch; differs from `maxLocked` while an enable/disable is pending. */
  maxLockedNext: boolean;
  /** On-chain early-exit slash for a withdrawal now; null while a change is pending (projected value is in `projectedSlashBps`). */
  slashBps: number | null;
  projectedSlashBps: number;
  slashedAmount: string;
  returnedAmount: string;
  pendingReward: string | null;
  power?: string | null;
  nextPower?: string | null;
  epochsRemaining: number;
}

export interface PoolConfigView {
  minStakeEpochs: number;
  maxStakeEpochs: number;
  stakeActivationDelay: number;
  maxSlashBps: number;
  minEarlyExitSlashBps: number;
  restakedRewardWeightBonusBps: number;
  moveWeightPenaltyBps: number;
}

export type DataSource = 'indexer' | 'chain' | 'local';

export interface PositionsView {
  rewardSource?: { indexedBlock?: number; indexedAt?: number; error?: string };
  displaySource?: DisplaySource;
  currentEpoch: number;
  config: PoolConfigView;
  positions: PositionView[];
  totals: { activeStake: string; pendingStake: string; pendingRewards: string | null; open: number };
  /** Where closed positions came from; 'chain' means only open positions are listed. */
  historySource: DataSource;
}

export interface EpochAmount { epoch: number; amount: string; claimed?: boolean; }

export interface LegacySellerPayout {
  destination: 'wallet' | 'locked' | 'unknown';
  recipient: string | null;
}

export interface RewardsView {
  /** Before browser wallet connection, only the originating buyer account is read. */
  scope?: 'buyer' | 'all';
  historySource?: DataSource;
  currentEpoch: number;
  firstRewardedEpoch: number | null;
  staker: { total: string | null; positions: Array<{ id: number; agentId: number; amount: string; closed: boolean }>; source?: { indexedBlock?: number; indexedAt?: number; error?: string }; };
  sellerUsage: { total: string; agentId: number; epochs: EpochAmount[]; claimable: boolean };
  buyerUsage: { total: string; epochs: EpochAmount[]; operator: string | null; claimable: boolean; recipient: string | null };
  legacy: { seller: string; buyer: string; contract: string | null; buyerClaimable: boolean; sellerPayout?: LegacySellerPayout };
  locked: { locked: string; claimable: string; policy: string | null; pool: string | null };
  total: string | null;
}

/** One epoch's settled USDC volume for a seller (6 decimals). */
export interface EpochVolume { epoch: number; usdc: string; }

/** Explorer-sourced seller profile (Antscan); null fields when the explorer has no record. */
export interface SellerProfile {
  fetchedAt?: number;
  stale?: boolean;
  name: string | null;
  providers: string[];
  modelsServed: number | null;
  uniqueBuyers: number | null;
  requestCount: string | null;
  lifetimeVolumeUsdc: string | null;
  ghostRate: number | null;
  lastSettledAt: number | null;
}

export interface SellerModelsView {
  fetchedAt: number;
  catalogStatus: 'live' | 'stale' | 'unavailable';
  catalogUpdatedAt: number | null;
  offerings: Array<{ id: string; name: string; provider: string; categories: string[]; inputUsdPerMillion: number | null; outputUsdPerMillion: number | null }>;
  usageStatus: 'available' | 'unavailable';
  usageError: string | null;
  period: { epoch: number; from: number; to: number } | null;
  totals: { settledVolumeUsdc: string; attributedVolumeUsdc: string; unattributedVolumeUsdc: string | null; excessAttributedVolumeUsdc: string } | null;
  usage: Array<{ serviceId: string; name: string; requests: string; inputTokens: string; outputTokens: string; volumeUsdc: string }>;
}

/** A pool held down by the power cap: its reward, raw power and every other pool's power. */
export interface CappedPool { reward: string; power: string; others: string; }
export interface PoolCapProjection {
  /** The epoch whose share applies: the next one. */
  epoch: number;
  shareBps: number;
  reward: string;
  countedPower: string;
  powerCeiling: string | null;
  rivals: CappedPool[];
  apr: number | null;
}
export interface PoolYield {
  reward?: string | null;
  power?: string | null;
  /** Staker budget for the epoch; lets a new stake's own points join the pool's share. */
  budget?: string | null;
  /**
   * This epoch priced under the power cap that stake added now earns under. The fields above stay
   * what the epoch paid. Absent without a cap, or when not every pool's usage is known.
   */
  underCap?: PoolCapProjection;
  minLockEpochs?: number | null;
  maxLockEpochs?: number | null;
  epoch: number;
  startsAt: number;
  endsAt: number;
  apr: number | null;
  apy: number | null;
  status: 'settled' | 'estimated' | 'unavailable';
}
/** One indexed epoch of a seller pool: stake, power, settled volume and the staker emission it earned. */
export interface PoolEpochPoint {
  epoch: number;
  activeStake: string;
  weight: string;
  volumeUsdc: string;
  requests: string;
  /** Staker emission for the epoch; settled once a claim finalises it, otherwise the indexer's running figure. */
  emission: string;
  settled: boolean;
}

/** A seller service with a verdict, linked to its Antscan audit page. */
export interface VerificationServiceLink { service: string; url: string; }

/**
 * The seller's live model-verification verdicts. The verification points policy scales the
 * seller's (and its buyers') points by one multiplier from them, which moves this pool's rewards.
 */
export interface PoolVerification {
  sameCount: number;
  diffCount: number;
  /** Points multiplier in bps (10,000 = unchanged); null when the policy rates could not be read. */
  pointsMultiplierBps: number | null;
  sameServices: VerificationServiceLink[];
  diffServices: VerificationServiceLink[];
}

export interface PoolView {
  displaySource?: DisplaySource;
  /** Present when the seller has at least one SAME or DIFF verdict on Antscan. */
  verification?: PoolVerification;
  /** Per-epoch history (oldest first) for charts; present on the single-pool endpoint when the indexer is reachable. */
  history?: PoolEpochPoint[];
  openPositions?: number;
  totalPositions?: number;
  stakers?: number | null;
  yield?: PoolYield;
  /** The epoch in progress: its reward is the pool's running share of this epoch's staker budget. */
  liveYield?: PoolYield;
  statsUpdatedAt?: number;
  volumeStatus?: 'available' | 'unavailable' | 'stale';
  agentId: number;
  seller: string | null;
  profile: SellerProfile | null;
  hasPool: boolean;
  /** Whether a seller binding exists so `stake` into this agent will succeed. */
  stakeable: boolean;
  activeStake: string;
  /** Pool power (weight) this epoch. */
  weight: string;
  /** Pool power that counts toward rewards this epoch: `weight`, limited by the pool power cap. */
  countedWeight?: string;
  /** Counted power as a share of network power this epoch, as the cap measures it. */
  powerShareBps: number;
  securityShareBps: number;
  /** Settled USDC volume: current epoch first, then previous epochs. */
  volumes: EpochVolume[];
  usagePoints: string;
  weightedUsagePoints: string;
  lastEpochUsagePoints: string;
  /** Last epoch's staker emission for the pool; estimated from usage until a claim settles it. */
  lastEpochEmission: string | null;
  lastEpochEmissionSettled: boolean;
  /** Staker ANTS per 1,000 units of pool power last epoch (estimated until settled; null with no usage). */
  lastEpochRewardPer1kPower: string | null;
  /** Projected staker ANTS per 1,000 units of pool power this epoch from current usage. */
  projectedRewardPer1kPower: string | null;
  /** Stake in open positions that activates at a later epoch (indexer-sourced; absent from chain-only rows). */
  pendingStake?: string;
  /** Pool stake and power next epoch, read on-chain at the pool's last snapshot (indexer-sourced; absent when unknown). */
  nextActiveStake?: string;
  nextWeight?: string;
  /** `nextWeight` limited by next epoch's pool power cap. */
  nextCountedWeight?: string;
  yourStake: string;
  /** Your stake in this pool whose activation epoch is still ahead. */
  yourPendingStake: string;
  /** Your part of the pool's counted power this epoch. */
  yourPower: string;
  /** Your power as a share of the pool's power. */
  yourPoolShareBps: number;
  yourPositionIds: number[];
}

export interface PoolsView {
  displaySource?: DisplaySource;
  currentEpoch: number;
  firstRewardedEpoch: number | null;
  totalActiveStake: string;
  totalPowerWeight: string;
  /** Network settled USDC volume for the same epochs as each pool's `volumes`. */
  networkVolumes: EpochVolume[];
  stakerBudget: string;
  yourTotalPower: string;
  /** Your power as a share of all pools' power. */
  yourNetworkShareBps: number;
  /** Your stake across pools that activates at a later epoch. */
  yourPendingStake: string;
  /** Antscan has not caught up with your latest transaction; your personal pool figures are omitted until it does. */
  walletSyncing?: boolean;
  explorer: string | null;
  /** 'indexer' = full pool statistics from the explorer; 'chain' = only the pools this wallet stakes in, read live. */
  source: DataSource;
  sourceError: string | null;
  pools: PoolView[];
}

export interface UsageEpochView {
  epoch: number;
  buyerPoints: string;
  weightedBuyerPoints: string;
  sellerPoints: string;
  agentId: number;
  totalBuyerPoints: string;
  totalSellerPoints: string;
  totalPoolPoints: string;
  totalWeightedPoolPoints: string;
}

export interface UsageView {
  currentEpoch: number;
  firstRewardedEpoch: number | null;
  epochs: UsageEpochView[];
  totals: { buyerPoints: string; buyerWeightedPoints: string; networkBuyerPoints: string; networkSellerPoints: string };
  pointsPolicy: string | null;
  poolWeightPolicy: string | null;
  minimumAccountedPoolPower: string | null;
  /** Per-epoch rows come from the indexer; without one the list is empty. */
  source: DataSource;
  sourceError: string | null;
}

/** `shareBps` is a share of the epoch emission in `EmissionsView.shareDenominator` units (100,000 = 100%). */
export interface MinterView { name: string; id: string; controller: string; shareBps: number; editable: boolean; epochBudget: string; }

export interface NetworkStakerConfig {
  minShareBps: number;
  maxShareBps: number;
  stakeShareTarget: string;
}

export interface NetworkUsageConfig {
  buyerMinShareBps: number;
  buyerMaxShareBps: number;
  sellerMinShareBps: number;
  sellerMaxShareBps: number;
  volumeShareTarget: string;
}

export interface NetworkSnapshot {
  chainId: string;
  evmChainId: number;
  blockNumber: number;
  blockTimestamp: number;
  fetchedAt: number;
  activation: 'active' | 'not-active' | 'unverified';
  epoch: EpochInfo;
  shareDenominator: number;
  initialEmission: string;
  halvingInterval: number;
  emission: string | null;
  nextEmission: string | null;
  cumulativeScheduled: string | null;
  totalSupply: string | null;
  maxSupply: string | null;
  totalActiveStake: string | null;
  totalPowerWeight: string | null;
  usageVolume: string | null;
  buckets: Array<{ name: string; id: string; controller: string | null; budget: string | null; nextBudget: string | null }>;
  budgets: { staker: string | null; buyer: string | null; seller: string | null };
  stakerConfig: NetworkStakerConfig | null;
  nextStakerConfig: NetworkStakerConfig | null;
  scaledStakeTarget: string | null;
  usageConfig: NetworkUsageConfig | null;
  nextUsageConfig: NetworkUsageConfig | null;
  contracts: Record<string, string>;
  errors: string[];
}

export interface EmissionsView {
  currentEpoch: number;
  effectiveEpoch: number | null;
  genesis: number;
  epochDuration: number;
  halvingInterval: number;
  initialEmission: string;
  currentRate: string;
  cumulativeThroughCurrent: string;
  shareDenominator: number;
  minters: MinterView[];
  emissionsReserve: string | null;
  legacyEscrow: string | null;
  /** Share values below use `shareDenominator` units of the epoch emission, not basis points. */
  dynamicStaker: { minShareBps: number; maxShareBps: number; stakeShareTarget: string } | null;
  dynamicUsage: { buyerMinShareBps: number; buyerMaxShareBps: number; sellerMinShareBps: number; sellerMaxShareBps: number; volumeShareTarget: string } | null;
  legacy: { contract: string; sellerPct: number; buyerPct: number; reservePct: number; teamPct: number; currentEpoch: number } | null;
}

export interface VerificationView {
  registry: {
    address: string; verifier: string; verifierHash: string; blockhashStore: string; sellerProgramVKey: string;
    periodStartBlock: number; periodEndBlock: number; thresholdBps: number;
  } | null;
  seller: {
    seller: string; provenWashVolume: string; totalSellerVolume: string; provenWashShareBps: number;
    evidenceDigest: string; isProvenWashTrader: boolean;
  } | null;
  policies: Array<{ address: string; washTradingRegistry: string | null }>;
  pointsPolicy: string | null;
  enforced: boolean;
}

export interface ProofStatusView {
  proofId: string; staged: boolean; finalized: boolean;
  authenticatedBlockReferenceCount: number; authenticatedBlockChunkCount: number;
}

export interface SellerView {
  address: string;
  agentId: number;
  identityRegistered: boolean;
  registryBound: boolean;
  eligible: boolean;
  legacyStake: string;
  legacyEligibilityEnabled: boolean | null;
  minPoolStake: string | null;
  poolActiveStake: string;
  starter: {
    contract: string | null; initialized: boolean; remaining: string; amount: string; endEpoch: number;
    legacyEligible: boolean; expired: boolean; claimable: boolean;
  } | null;
}

export interface JobStep { at: number; label: string; hash?: string; }
export interface JobView {
  id: string;
  kind: string;
  /** Signing wallet that started the job (browser sessions; absent for local-signer runs). */
  owner?: string;
  status: 'running' | 'done' | 'failed';
  steps: JobStep[];
  result?: unknown;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

// ── action payloads ────────────────────────────────────────────────────
export interface StakeRequest { agentId: number; amount: string; epochs: number; }
export interface MoveRequest { positionIds: number[]; toAgentId: number; }
export interface SplitRequest { positionId: number; amount: string; }
export interface MergeRequest { positionIds: number[]; }
export interface ExtendRequest { positionId: number; epochs: number; }
export interface MaxLockRequest { positionId: number; enable: boolean; }
export interface WithdrawRequest { positionIds: number[]; acceptSlashing: boolean; maxSlashedAmount?: string; }
export type RewardBucket = 'staker' | 'seller' | 'buyer' | 'legacy' | 'locked';
export interface ClaimRequest { buckets: RewardBucket[]; recipient?: string; scope?: 'buyer' | 'wallet'; expectedLegacySellerRecipient?: string; }
export interface RestakeRequest { positionIds?: number[]; epochs: number; }
export interface StakeUsageRequest { side: 'seller' | 'buyer'; epochs: number; stakeAgentId?: number; }
/** Restake staker + seller usage (+ buyer usage when operator) rewards in one job; `targetAgentId` moves the new positions into that pool. */
export interface CompoundRequest { includeBuyer?: boolean; epochs: number; targetAgentId?: number; stakeAgentId?: number; }
export interface SubmitProofRequest { artifact: unknown; }

/**
 * One epoch of one emissions contract (`source`, lowercase): a colony pool
 * keeps ANTS weights, pulled ANTS and claims per pair, since epoch N of one
 * emissions contract has nothing to do with epoch N of another.
 */
export interface ColonyEpoch {
  source: string;
  epoch: number;
}

/**
 * An epoch's seller emissions a colony pool can pull with
 * claimEpochEmissions(source, epochs): from the registry's current emissions
 * contract, or one it replaced that the pool earned under.
 */
export type ColonyEmissionsPull = ColonyEpoch;

/** What AntseedColonyPool contracts owe this wallet as the payout address of one or more Macs. */
export interface ColonyPoolsView {
  pools: Array<{
    address: string;
    /** USDC base units. */
    usdcOwed: string;
    /** ANTS wei, from emissions already pulled into the pool. */
    antsOwed: string;
    /**
     * The part of `antsOwed` the pool owes this wallet outright rather than by
     * epoch (its operator fee, or the emissions of an epoch it credited no
     * USDC in): claiming takes it with claimOwedAnts.
     */
    outrightAnts?: string;
    /** Finished epochs with ANTS owed, each with its emissions contract (claimAnts(source, epochs)). */
    antsEpochs: ColonyEpoch[];
    /**
     * Finished epochs whose emissions the pool hasn't pulled yet and whose pull
     * brings this wallet ANTS, with the emissions contract each is pulled from:
     * those it earned in, and those that credit it outright (it takes the
     * pool's operator fee, or is the remainder recipient of an epoch nobody
     * earned in). An epoch can come from more than one. Claiming pulls them first.
     */
    pulls: ColonyEmissionsPull[];
    /**
     * Macs linked to this wallet from this dashboard whose own ANTS (epochs
     * outside what the link moved) are still theirs: claiming sends them here
     * with claimAntsFor(worker, source, epochs). Counted in `antsOwed`.
     */
    workerAnts?: Array<{ worker: string; antsOwed: string; antsEpochs: ColonyEpoch[] }>;
    /** Why this pool could not be read; its amounts are then zero and must not be claimed. */
    error?: string;
    /**
     * Why its ANTS could not be read, when its USDC could: `usdcOwed` stands and can be claimed on
     * its own, while the ANTS amounts are then zero and must not be claimed.
     */
    antsError?: string;
    /** Linked through this dashboard (not configured), so it can be forgotten here. */
    forgettable: boolean;
  }>;
}

export interface ColonyPoolForgetRequest {
  pool: string;
}

export interface ColonyPoolClaimRequest {
  pool: string;
  usdc: boolean;
  ants: boolean;
}

export interface WorkerPayoutLinkRequest {
  /** The `antseed-link:` code the Mac app copies. */
  code: string;
}
