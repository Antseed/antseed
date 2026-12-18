import { getAddress, type AbstractSigner } from 'ethers';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedVerificationRewards`: the verification share of emissions, one shared credit pool per epoch that
 * every approved audit feeds, split by credits alone. Credits are keyed by the auditor's payout recipient for
 * the audited epoch. `claimAuditorReward` pays the caller; `claimAuditorRewardFor` is permissionless and pays
 * the named recipient (a cold payout wallet). Credits land only while their epoch is current; an epoch is
 * claimable (`isClaimable`) `claimDelayEpochs` whole epochs after it ends (by default 0, so at `e + 1`).
 */
export const VERIFICATION_REWARDS_ABI = [
  'function BPS() view returns (uint256)',
  'function claimAuditorReward(uint256 epoch) returns (uint256 claimedAmount)',
  'function claimAuditorRewardFor(uint256 epoch, address recipient) returns (uint256 claimedAmount)',
  'function claimDelayEpochs() view returns (uint8)',
  'function claimed(uint256 epoch, address recipient) view returns (bool done)',
  'function DEFAULT_MAX_AUDITOR_SHARE_BPS() view returns (uint16)',
  'function DEFAULT_MAX_CREDITS_PER_AUDITOR_PER_EPOCH() view returns (uint32)',
  'function emissionsGate() view returns (address)',
  'function epochBudget(uint256 epoch) view returns (uint256)',
  'function epochRemainderSettled(uint256 epoch) view returns (bool settled)',
  'function epochTotalCredits(uint256 epoch) view returns (uint256 credits)',
  'function firstEpoch() view returns (uint256)',
  'function highestClaimableEpochPlusOne() view returns (uint256)',
  'function isAudit(address audit) view returns (bool allowed)',
  'function isClaimable(uint256 epoch) view returns (bool)',
  'function MAX_CLAIM_DELAY_EPOCHS() view returns (uint8)',
  'function maxAuditorShareBpsAt(uint256 epoch) view returns (uint16)',
  'function maxCreditsPerAuditorPerEpoch() view returns (uint32)',
  'function MIN_CLAIM_DELAY_EPOCHS() view returns (uint8)',
  'function minterId() view returns (bytes32)',
  'function minterIdMatches() view returns (bool)',
  'function paused() view returns (bool)',
  'function pendingAuditorReward(address recipient, uint256 epoch) view returns (uint256 reward, uint256 overflowToReserve)',
  'function pendingEpochRemainder(uint256 epoch) view returns (uint256)',
  'function recipientCredits(uint256 epoch, address recipient) view returns (uint256 credits)',
  'function REWARDS_OFF() view returns (uint64)',
  'function rewardsStartEpoch() view returns (uint64)',
  'function setAudit(address audit, bool allowed)',
  'function settleEpochRemainder(uint256 epoch) returns (uint256 burnedAmount, uint256 reserveAmount)',
  'event AuditorRewardClaimed(uint256 indexed epoch, address indexed recipient, uint256 credits, uint256 totalCredits, uint256 grossAmount, uint256 claimableAmount, uint256 reserveAmount)',
  'event AuditSet(address indexed audit, bool allowed)',
  'event ClaimableEpochFloorSet(uint256 highestClaimableEpochPlusOne)',
  'event ClaimDelayEpochsSet(uint8 claimDelayEpochs)',
  'event CreditsForfeited(uint256 indexed epoch, address indexed recipient, uint256 credits)',
  'event CreditsRecorded(address indexed audit, uint256 indexed auditedEpoch, address indexed recipient, uint256 requested, uint256 credited)',
  'event MaxAuditorShareBpsSet(uint16 shareBps, uint256 fromEpoch)',
  'event MaxCreditsPerAuditorPerEpochSet(uint32 maxCredits)',
  'event Paused(address account)',
  'event RewardsStartEpochSet(uint64 epoch)',
  'event Unpaused(address account)',
  'event VerificationRemainderSettled(uint256 indexed epoch, uint256 unallocatedAmount, uint256 burnedAmount, uint256 reserveAmount)',
  'error AlreadyClaimed()',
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
  'error OwnableUnauthorizedAccount(address account)',
  'error ReentrancyGuardReentrantCall()',
] as const;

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
  /** Whole epochs between an epoch ending and its credits turning claimable (`e + 1 + delay <= currentEpoch`). */
  async claimDelayEpochs(): Promise<number> { return Number(await this.readOne('claimDelayEpochs')); }
  /** First audited epoch whose credits are granted; `VERIFICATION_REWARDS_OFF` while rewards are off. */
  async rewardsStartEpoch(): Promise<bigint> { return BigInt(await this.readOne('rewardsStartEpoch')); }
  /** Most credits one recipient collects in one epoch, across all audits. */
  async maxCreditsPerAuditorPerEpoch(): Promise<number> { return Number(await this.readOne('maxCreditsPerAuditorPerEpoch')); }
  async paused(): Promise<boolean> { return Boolean(await this.readOne('paused')); }
  /** Whether the emissions gate pays this contract as the minter it was deployed for. */
  async minterIdMatches(): Promise<boolean> { return Boolean(await this.readOne('minterIdMatches')); }

  async isAudit(audit: string): Promise<boolean> { return Boolean(await this.readOne('isAudit', audit)); }
  /** The whole verification budget of `epoch`, shared by every audit's credits. */
  async epochBudget(epoch: number | bigint): Promise<bigint> { return this.readOne<bigint>('epochBudget', big(epoch)); }
  async maxAuditorShareBpsAt(epoch: number | bigint): Promise<number> { return Number(await this.readOne('maxAuditorShareBpsAt', big(epoch))); }

  async isClaimable(epoch: number | bigint): Promise<boolean> { return Boolean(await this.readOne('isClaimable', big(epoch))); }
  async recipientCredits(epoch: number | bigint, recipient: string): Promise<bigint> {
    return this.readOne<bigint>('recipientCredits', big(epoch), recipient);
  }
  async epochTotalCredits(epoch: number | bigint): Promise<bigint> { return this.readOne<bigint>('epochTotalCredits', big(epoch)); }
  async claimed(epoch: number | bigint, recipient: string): Promise<boolean> {
    return Boolean(await this.readOne('claimed', big(epoch), recipient));
  }
  /** Note the argument order: (recipient, epoch), unlike the other reads' (epoch, recipient). */
  async pendingAuditorReward(recipient: string, epoch: number | bigint): Promise<PendingAuditorReward> {
    const [reward, overflow] = await this.read('pendingAuditorReward', recipient, big(epoch));
    return { reward: BigInt(reward), overflowToReserve: BigInt(overflow) };
  }
  async pendingEpochRemainder(epoch: number | bigint): Promise<bigint> { return this.readOne<bigint>('pendingEpochRemainder', big(epoch)); }
  async epochRemainderSettled(epoch: number | bigint): Promise<boolean> { return Boolean(await this.readOne('epochRemainderSettled', big(epoch))); }

  /** Claims the signer's own reward for `epoch`; it pays the signer. */
  claimAuditorReward(signer: AbstractSigner, epoch: number | bigint): Promise<VerificationWriteResult> {
    return this.write(signer, 'claimAuditorReward', big(epoch));
  }
  /** Claims `recipient`'s reward for `epoch` (anyone may send it); it pays `recipient`. */
  claimAuditorRewardFor(signer: AbstractSigner, epoch: number | bigint, recipient: string): Promise<VerificationWriteResult> {
    return this.write(signer, 'claimAuditorRewardFor', big(epoch), recipient);
  }
  /** Burns or reserves the budget of an epoch nobody earned credits in (permissionless, once per epoch). */
  settleEpochRemainder(signer: AbstractSigner, epoch: number | bigint): Promise<VerificationWriteResult> {
    return this.write(signer, 'settleEpochRemainder', big(epoch));
  }
  /** Owner only: lets an audit grant credits into the shared pool, or stops it. */
  setAudit(signer: AbstractSigner, audit: string, allowed: boolean): Promise<VerificationWriteResult> {
    return this.write(signer, 'setAudit', audit, allowed);
  }
}
