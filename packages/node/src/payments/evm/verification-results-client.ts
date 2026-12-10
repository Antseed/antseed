import { Contract, getAddress, type AbstractSigner } from 'ethers';
import { BaseEvmClient } from './base-evm-client.js';

/**
 * `AntseedVerificationResults`: verdicts and verification rewards, for every audit (KBF, activity
 * quorum audits). Every reward read and write takes the audit contract it is about.
 */
export const VERIFICATION_RESULTS_ABI = [
  'function serviceStatus(uint256 agentId,bytes32 serviceHash) external view returns ((bytes32 modelHash,uint8 verdict,uint64 updatedAt,uint64 epoch,address audit,uint64 validUntilEpoch))',
  'function agentStatus(uint256 agentId) external view returns ((uint16 verifiedCount,uint16 diffCount))',
  'function isVerified(uint256 agentId) external view returns (bool)',
  'function liveVerdict(uint256 agentId,bytes32 serviceHash) external view returns (uint8)',
  'function serviceClears(uint256 agentId,bytes32 serviceHash) external view returns (uint256)',
  'function diffChanges(uint256 agentId,bytes32 serviceHash) external view returns (uint256)',
  'function emissionsGate() external view returns (address)',
  'function currentEpoch() external view returns (uint256)',
  'function isAudit(address audit) external view returns (bool)',
  'function auditShareBps(address audit) external view returns (uint16)',
  'function auditShareBpsAt(address audit,uint256 epoch) external view returns (uint16)',
  'function auditBudget(address audit,uint256 epoch) external view returns (uint256)',
  'function rewardsStartEpoch(address audit) external view returns (uint64)',
  'function maxCreditsPerAuditorPerEpoch(address audit) external view returns (uint32)',
  'function maxAuditorShareBps(address audit) external view returns (uint16)',
  'function epochCredits(address audit,uint256 epoch) external view returns (uint256)',
  'function auditorEpochCredits(address audit,uint256 epoch,address auditor) external view returns (uint256)',
  'function auditorEpochClaimed(address audit,uint256 epoch,address auditor) external view returns (bool)',
  'function claimAuditorReward(address audit,uint256 epoch) external',
  'function pendingAuditorReward(address audit,address auditor,uint256 epoch) external view returns (uint256)',
  'function paused() external view returns (bool)',
  'event ServiceStatusChanged(uint256 indexed agentId,bytes32 indexed serviceHash,bytes32 modelHash,uint8 previous,uint8 current,address audit,uint256 epoch,uint256 validUntilEpoch)',
  'event ServiceCleared(uint256 indexed agentId,bytes32 indexed serviceHash,uint256 epoch,uint256 clears)',
  'event AgentStatusChanged(uint256 indexed agentId,uint16 verifiedCount,uint16 diffCount)',
  'event Credited(address indexed audit,uint256 indexed epoch,address indexed auditor,uint256 credits)',
  'event AuditorRewardClaimed(address indexed audit,uint256 indexed epoch,address indexed auditor,uint256 credits,uint256 totalCredits,uint256 grossAmount,uint256 claimableAmount,uint256 reserveAmount)',
] as const;

export interface VerificationResultsClientConfig {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  /** The `AntseedVerificationResults` contract. */
  contractAddress: string;
  evmChainId?: number;
  receiptWaitLimitMs?: number;
}

/** Credits one auditor earned in an epoch for one audit, and that audit's total for the epoch. */
export interface AuditorCredits {
  auditor: bigint;
  total: bigint;
}

/** One audit's reward settings on the results contract. */
export interface AuditRewardSettings {
  /** First epoch whose audits earn credits (`VERIFICATION_REWARDS_OFF` while rewards are off). */
  rewardsStartEpoch: bigint;
  /** The audit's share of the verification bucket, in bps. */
  shareBps: number;
  /** The most of that share one auditor can receive, in bps. */
  maxAuditorShareBps: number;
}

const NO_READ_CACHE = { cacheTimeout: -1 } as const;

/**
 * Reads and writes on `AntseedVerificationResults`. The KBF `VerifierClient` and the
 * `ActivityAuditsClient` both use it, each passing its own audit contract.
 */
export class VerificationResultsClient extends BaseEvmClient {
  constructor(config: VerificationResultsClientConfig) {
    super(config.rpcUrl, config.contractAddress, config.fallbackRpcUrls, config.evmChainId, {
      ...NO_READ_CACHE,
      ...(config.receiptWaitLimitMs === undefined ? {} : { receiptWaitLimitMs: config.receiptWaitLimitMs }),
    });
  }

  private _contract(): Contract {
    return new Contract(this._contractAddress, VERIFICATION_RESULTS_ABI, this._provider);
  }

  /** Claimable reward of a finalized epoch: `pendingAuditorReward(audit, auditor, epoch)`. */
  async pendingAuditorReward(audit: string, auditor: string, epoch: number | bigint): Promise<bigint> {
    return BigInt(await this._contract().getFunction('pendingAuditorReward')(
      getAddress(audit), getAddress(auditor), BigInt(epoch),
    ));
  }

  /**
   * Claims rewards of one audit, one transaction per epoch as the contract takes them:
   * `claimAuditorReward(audit, epoch)`. Returns the transaction hashes in order.
   */
  async claimAuditorRewards(signer: AbstractSigner, audit: string, epochs: readonly (number | bigint)[]): Promise<string[]> {
    const target = getAddress(audit);
    const hashes: string[] = [];
    for (const epoch of epochs) {
      hashes.push(await this._execWrite(signer, VERIFICATION_RESULTS_ABI, 'claimAuditorReward', target, BigInt(epoch)));
    }
    return hashes;
  }

  /** Credits the auditor earned in `epoch` for `audit`, and the audit's epoch total. */
  async auditCredits(audit: string, auditor: string, epoch: number | bigint): Promise<AuditorCredits> {
    const results = this._contract();
    const target = getAddress(audit);
    const [auditorCredits, total] = await Promise.all([
      results.getFunction('auditorEpochCredits')(target, BigInt(epoch), getAddress(auditor)),
      results.getFunction('epochCredits')(target, BigInt(epoch)),
    ]);
    return { auditor: BigInt(auditorCredits), total: BigInt(total) };
  }

  /** Whether the auditor already claimed `audit`'s reward for `epoch`. */
  async auditorEpochClaimed(audit: string, auditor: string, epoch: number | bigint): Promise<boolean> {
    return Boolean(await this._contract().getFunction('auditorEpochClaimed')(
      getAddress(audit), BigInt(epoch), getAddress(auditor),
    ));
  }

  /** Per-auditor credit cap per epoch for `audit`. */
  async maxCreditsPerAuditorPerEpoch(audit: string): Promise<bigint> {
    return BigInt(await this._contract().getFunction('maxCreditsPerAuditorPerEpoch')(getAddress(audit)));
  }

  /** `audit`'s reward settings; the share for `epoch`, or the latest setting when omitted. */
  async rewardSettings(audit: string, epoch?: number | bigint): Promise<AuditRewardSettings> {
    const results = this._contract();
    const target = getAddress(audit);
    const [start, share, cap] = await Promise.all([
      results.getFunction('rewardsStartEpoch')(target),
      epoch === undefined
        ? results.getFunction('auditShareBps')(target)
        : results.getFunction('auditShareBpsAt')(target, BigInt(epoch)),
      results.getFunction('maxAuditorShareBps')(target),
    ]);
    return { rewardsStartEpoch: BigInt(start), shareBps: Number(share), maxAuditorShareBps: Number(cap) };
  }

  /** Whether `audit` is registered as an audit on the results contract. */
  async isAudit(audit: string): Promise<boolean> {
    return Boolean(await this._contract().getFunction('isAudit')(getAddress(audit)));
  }

  /** The emissions gate the results contract pinned at deployment. */
  async emissionsGate(): Promise<string> {
    return getAddress(String(await this._contract().getFunction('emissionsGate')()));
  }
}
