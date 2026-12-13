import { getAddress, type AbstractSigner } from 'ethers';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedVerificationRewards`: the verification share of emissions, split per paid audit (KBF V2,
 * billing) and epoch by credits. Credits are keyed by the auditor's payout recipient for the audited
 * epoch. Claims are permissionless and pay the recipient; an epoch is claimable once
 * `isClaimable(epoch)` (its own grace and claim delay, later than the registry's `claimableAt`).
 */
export const VERIFICATION_REWARDS_ABI = [
  'function auditBudget(address audit, uint256 epoch) view returns (uint256)',
  'function auditConfig(address audit) view returns ((bool listed, bool allowed, uint8 mode, uint32 maxCreditsPerAuditorPerEpoch, uint64 rewardsStartEpoch))',
  'function auditCount() view returns (uint256)',
  'function auditList(uint256) view returns (address)',
  'function auditShareBps(address audit) view returns (uint16)',
  'function auditShareBpsAt(address audit, uint256 epoch) view returns (uint16)',
  'function BPS() view returns (uint256)',
  'function claimAuditorReward(address audit, uint256 epoch, address recipient) returns (uint256 claimedAmount)',
  'function claimAuditorRewardsBatch(address[] audits, uint256[] epochs, address recipient) returns (uint256 totalClaimed)',
  'function claimDelayEpochs() view returns (uint8)',
  'function claimed(address audit, uint256 epoch, address recipient) view returns (bool done)',
  'function DEFAULT_MAX_AUDITOR_SHARE_BPS() view returns (uint16)',
  'function DEFAULT_MAX_CREDITS_PER_AUDITOR_PER_EPOCH() view returns (uint32)',
  'function emissionsGate() view returns (address)',
  'function epochBountiesTotal(address audit, uint256 epoch) view returns (uint256 amount)',
  'function epochDuration() view returns (uint256)',
  'function epochRemainderSettled(uint256 epoch) view returns (bool settled)',
  'function epochTotalCredits(address audit, uint256 epoch) view returns (uint256 credits)',
  'function firstEpoch() view returns (uint256)',
  'function genesis() view returns (uint256)',
  'function graceSeconds() view returns (uint32)',
  'function highestClaimableEpochPlusOne() view returns (uint256)',
  'function isAudit(address audit) view returns (bool)',
  'function isClaimable(uint256 epoch) view returns (bool)',
  'function MAX_AUDITS() view returns (uint256)',
  'function MAX_BATCH_CLAIMS() view returns (uint256)',
  'function MAX_CLAIM_DELAY_EPOCHS() view returns (uint8)',
  'function maxAuditorShareBpsAt(address audit, uint256 epoch) view returns (uint16)',
  'function MIN_CLAIM_DELAY_EPOCHS() view returns (uint8)',
  'function minterId() view returns (bytes32)',
  'function minterIdMatches() view returns (bool)',
  'function paused() view returns (bool)',
  'function pendingAuditorReward(address audit, address recipient, uint256 epoch) view returns (uint256 reward, uint256 overflowToReserve)',
  'function pendingEpochRemainder(uint256 epoch) view returns (uint256)',
  'function recipientBounties(address audit, uint256 epoch, address recipient) view returns (uint256 amount)',
  'function recipientCredits(address audit, uint256 epoch, address recipient) view returns (uint256 credits)',
  'function REWARDS_OFF() view returns (uint64)',
  'function settleEpochRemainder(uint256 epoch) returns (uint256 burnedAmount, uint256 reserveAmount)',
  'function totalShareBps() view returns (uint256)',
  'event AuditorRewardClaimed(address indexed audit, uint256 indexed epoch, address indexed recipient, uint256 credits, uint256 totalCredits, uint256 grossAmount, uint256 claimableAmount, uint256 reserveAmount)',
  'event AuditSet(address indexed audit, bool allowed, uint8 mode)',
  'event AuditShareBpsSet(address indexed audit, uint16 shareBps, uint256 fromEpoch)',
  'event BountyAwarded(address indexed audit, uint256 indexed epoch, address indexed recipient, uint256 amount)',
  'event ClaimableEpochFloorSet(uint256 highestClaimableEpochPlusOne)',
  'event ClaimDelayEpochsSet(uint8 claimDelayEpochs)',
  'event CreditsForfeited(address indexed audit, uint256 indexed epoch, address indexed recipient, uint256 forfeited)',
  'event CreditsRecorded(address indexed audit, uint256 indexed auditedEpoch, address indexed recipient, uint256 requested, uint256 credited)',
  'event GraceSecondsSet(uint32 graceSeconds)',
  'event MaxAuditorShareBpsSet(address indexed audit, uint16 shareBps, uint256 fromEpoch)',
  'event MaxCreditsPerAuditorPerEpochSet(address indexed audit, uint32 maxCredits)',
  'event Paused(address account)',
  'event RewardsStartEpochSet(address indexed audit, uint64 epoch)',
  'event Unpaused(address account)',
  'event VerificationRemainderSettled(uint256 indexed epoch, uint256 unallocatedAmount, uint256 burnedAmount, uint256 reserveAmount)',
  'error AlreadyClaimed()',
  'error BudgetExceeded()',
  'error CheckpointUnorderedInsertion()',
  'error EnforcedPause()',
  'error EpochClosed()',
  'error EpochNotClaimable()',
  'error ExpectedPause()',
  'error ForfeitWindowClosed()',
  'error InvalidAddress()',
  'error InvalidValue()',
  'error NotAudit()',
  'error NothingToClaim()',
  'error ReentrancyGuardReentrantCall()',
  'error SharesExceedBps()',
  'error TooManyAudits()',
  'error UnknownAudit()',
  'error WrongMode()',
] as const;

/** `AntseedVerificationRewards.AuditMode`. */
export const REWARDS_AUDIT_MODE = { PRO_RATA: 0, BOUNTY: 1 } as const;
/** `AntseedVerificationRewards.REWARDS_OFF`: an audit's start epoch while its rewards are off. */
export const V2_REWARDS_OFF = 2n ** 64n - 1n;

export interface AuditRewardsConfig {
  listed: boolean;
  allowed: boolean;
  mode: number;
  maxCreditsPerAuditorPerEpoch: number;
  rewardsStartEpoch: bigint;
}

export interface PendingAuditorReward {
  /** ANTS the recipient receives. */
  reward: bigint;
  /** ANTS above the per-auditor cap, sent to the emissions reserve in the same claim. */
  overflowToReserve: bigint;
}

export class VerificationRewardsClient extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, VERIFICATION_REWARDS_ABI);
  }

  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  async firstEpoch(): Promise<bigint> { return this.readOne<bigint>('firstEpoch'); }
  /** The rewards' own claim delay: it decides when an epoch's credits turn claimable, apart from the registry's. */
  async claimDelayEpochs(): Promise<number> { return Number(await this.readOne('claimDelayEpochs')); }
  async isAudit(audit: string): Promise<boolean> { return Boolean(await this.readOne('isAudit', audit)); }
  async auditConfig(audit: string): Promise<AuditRewardsConfig> {
    const [config] = await this.read('auditConfig', audit);
    return {
      listed: Boolean(config[0]),
      allowed: Boolean(config[1]),
      mode: Number(config[2]),
      maxCreditsPerAuditorPerEpoch: Number(config[3]),
      rewardsStartEpoch: BigInt(config[4]),
    };
  }
  async auditShareBpsAt(audit: string, epoch: number | bigint): Promise<number> { return Number(await this.readOne('auditShareBpsAt', audit, big(epoch))); }
  async maxAuditorShareBpsAt(audit: string, epoch: number | bigint): Promise<number> { return Number(await this.readOne('maxAuditorShareBpsAt', audit, big(epoch))); }
  async auditBudget(audit: string, epoch: number | bigint): Promise<bigint> { return this.readOne<bigint>('auditBudget', audit, big(epoch)); }
  async isClaimable(epoch: number | bigint): Promise<boolean> { return Boolean(await this.readOne('isClaimable', big(epoch))); }
  async recipientCredits(audit: string, epoch: number | bigint, recipient: string): Promise<bigint> {
    return this.readOne<bigint>('recipientCredits', audit, big(epoch), recipient);
  }
  async epochTotalCredits(audit: string, epoch: number | bigint): Promise<bigint> { return this.readOne<bigint>('epochTotalCredits', audit, big(epoch)); }
  async claimed(audit: string, epoch: number | bigint, recipient: string): Promise<boolean> {
    return Boolean(await this.readOne('claimed', audit, big(epoch), recipient));
  }
  /** Note the argument order: (audit, recipient, epoch), unlike the claims' (audit, epoch, recipient). */
  async pendingAuditorReward(audit: string, recipient: string, epoch: number | bigint): Promise<PendingAuditorReward> {
    const [reward, overflow] = await this.read('pendingAuditorReward', audit, recipient, big(epoch));
    return { reward: BigInt(reward), overflowToReserve: BigInt(overflow) };
  }
  async pendingEpochRemainder(epoch: number | bigint): Promise<bigint> { return this.readOne<bigint>('pendingEpochRemainder', big(epoch)); }
  async epochRemainderSettled(epoch: number | bigint): Promise<boolean> { return Boolean(await this.readOne('epochRemainderSettled', big(epoch))); }
  async paused(): Promise<boolean> { return Boolean(await this.readOne('paused')); }
  async maxBatchClaims(): Promise<number> { return Number(await this.readOne('MAX_BATCH_CLAIMS')); }
  async minterIdMatches(): Promise<boolean> { return Boolean(await this.readOne('minterIdMatches')); }

  claimAuditorReward(signer: AbstractSigner, audit: string, epoch: number | bigint, recipient: string): Promise<VerificationWriteResult> {
    return this.write(signer, 'claimAuditorReward', audit, big(epoch), recipient);
  }
  /** Claims (audit, epoch) pairs for one recipient in one transaction (at most `MAX_BATCH_CLAIMS`). */
  claimAuditorRewardsBatch(
    signer: AbstractSigner,
    claims: ReadonlyArray<{ audit: string; epoch: number | bigint }>,
    recipient: string,
  ): Promise<VerificationWriteResult> {
    return this.write(signer, 'claimAuditorRewardsBatch', claims.map((claim) => claim.audit), claims.map((claim) => big(claim.epoch)), recipient);
  }
  /** Burns or reserves the part of `epoch`'s budget no audit can pay (permissionless, once per epoch). */
  settleEpochRemainder(signer: AbstractSigner, epoch: number | bigint): Promise<VerificationWriteResult> {
    return this.write(signer, 'settleEpochRemainder', big(epoch));
  }
}
