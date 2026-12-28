import { getAddress, type AbstractSigner } from 'ethers';
import { positionOf, sortServiceResults, type EventPosition, type ModelAuditedEvent } from './common.js';
import type { AuditorRegistrySetEvent } from './kbf-audits-v2-client.js';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedBillingAudits`: billing audits (does the seller bill what it served).
 * One result per (agent, service) with a verdict and a mask of check bits. Each bit has a config
 * (`checkConfig`): whether it is enabled, and the penalty one confirmed fault of it costs; penalty 0
 * makes it observe-only (recorded, never penalizing). Any bit, observe-only or not, is confirmed once
 * `requiredFaultReports` distinct reporters flag that same bit in the same round. A confirmed FAULT keeps the
 * highest penalty among its confirmed bits, frozen; an agent's live cut is the sum over its faulted
 * services, capped at 100%, for the seller and the buyer alike. Like KBF, a submission is about the current
 * epoch only: it names it (`expectedEpoch`) and reverts with `EpochChanged` once the epoch has moved on.
 *
 * A reporter is an auditor's payout address in the epoch, not its key: reports, quorums and credit caps
 * count payouts, so auditors that share one are one reporter. A result for an agent owned by the auditor, by its payout
 * or by another address with the same payout is skipped (`SelfAuditSkipped`) without reverting the batch.
 *
 * Rules a batch must meet or it reverts whole (`InvalidResults`): a FAULT carries a non-zero mask of
 * enabled bits; a CLEAN or UNDETERMINED carries only observe-only bits; results strictly
 * ascending by (agentId, serviceHash), 1 to 256 of them.
 */
export const BILLING_AUDITS_ABI = [
  'function agentBillingStatus(uint256 agentId) view returns (uint32 cleanCount, uint32 faultCount, uint16 penaltyBps)',
  'function auditorRegistry() view returns (address)',
  'function checkConfig(uint8 checkBit) view returns ((bool enabled, uint16 penaltyBps))',
  'function configRound() view returns (uint64)',
  'function creditedAudits(uint256 epoch, address reporter, bytes32 modelHash) view returns (uint256 audits)',
  'function creditsFor(bytes32 modelHash) view returns (uint256)',
  'function creditsPerAudit() view returns (uint32)',
  'function currentEpoch() view returns (uint256)',
  'function emissionsGate() view returns (address)',
  'function enabledChecks() view returns (uint16)',
  'function faultFlagCount(bytes32 key, uint8 checkBit) view returns (uint256)',
  'function faultReplacementReports() view returns (uint8)',
  'function identityRegistry() view returns (address)',
  'function isBillingClean(uint256 agentId) view returns (bool)',
  'function liveBillingVerdict(uint256 agentId, bytes32 serviceHash) view returns (uint8)',
  'function liveEffect(uint256 agentId) view returns ((uint16 sellerCapBps, uint16 buyerCapBps, uint16 sellerBonusBps, uint16 buyerBonusBps, uint8 flags))',
  'function MAX_CHECKS() view returns (uint8)',
  'function MAX_EVIDENCE_URI_BYTES() view returns (uint256)',
  'function MAX_REQUIRED_REPORTS() view returns (uint8)',
  'function MAX_RESULTS_PER_AUDIT() view returns (uint256)',
  'function MAX_VALIDITY_EPOCHS() view returns (uint8)',
  'function maxCreditsPerModelPerEpoch() view returns (uint32)',
  'function modelCreditsPerAudit(bytes32 modelHash) view returns (uint32 credits)',
  'function observeChecks() view returns (uint16)',
  'function reportCount(bytes32 key, uint8 verdict) view returns (uint256)',
  'function reportFlagsOf(bytes32 key, address reporter) view returns (uint16)',
  'function reportKey(uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash, uint256 round) pure returns (bytes32)',
  'function reportOf(bytes32 key, address reporter) view returns (uint8 verdict, uint16 faultFlags)',
  'function reportRound(uint256 agentId, bytes32 serviceHash) view returns (uint256)',
  'function requiredCleanReports() view returns (uint8)',
  'function requiredFaultReports() view returns (uint8)',
  'function requiredRole() view returns (uint32)',
  'function requiredUndeterminedReports() view returns (uint8)',
  'function rewards() view returns (address)',
  'function sellerPools() view returns (address)',
  'function serviceStatus(uint256 agentId, bytes32 serviceHash) view returns ((bytes32 modelHash, uint8 verdict, uint16 penaltyBps, uint16 faultFlags, uint16 observedFlags, uint64 epoch, uint64 validUntilEpoch, uint64 updatedAt))',
  'function setAuditorRegistry(address newRegistry)',
  'function submitBillingAudit(uint256 expectedEpoch, bytes32 modelHash, bytes32 evidenceHash, string evidenceUri, (uint256 agentId, bytes32 serviceHash, uint8 verdict, uint16 faultFlags)[] serviceResults)',
  'function validityEpochs() view returns (uint8)',
  'event AuditCredited(uint256 indexed epoch, address indexed recipient, bytes32 indexed modelHash, uint256 requested, uint256 credited)',
  'event AuditorRegistrySet(address indexed auditorRegistry)',
  'event BillingCheckObserved(uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, bytes32 modelHash, uint16 observedFlags)',
  'event BillingModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)',
  'event BillingServiceCleared(uint256 indexed agentId, bytes32 indexed serviceHash, uint256 epoch, uint256 roundNonce)',
  'event BillingServiceStatusChanged(uint256 indexed agentId, bytes32 indexed serviceHash, bytes32 modelHash, uint8 verdict, uint8 previous, uint16 penaltyBps, uint16 faultFlags, uint64 validUntilEpoch)',
  'event CheckConfigSet(uint8 indexed checkBit, (bool enabled, uint16 penaltyBps) config, uint64 configRound)',
  'event CreditsPerAuditSet(uint32 credits)',
  'event MaxCreditsPerModelPerEpochSet(uint32 maxCredits)',
  'event ModelCreditsPerAuditSet(bytes32 indexed modelHash, uint32 credits)',
  'event ReportParamsSet(uint8 requiredCleanReports, uint8 requiredUndeterminedReports, uint8 requiredFaultReports, uint8 faultReplacementReports, uint8 validityEpochs)',
  'event SelfAuditSkipped(uint256 indexed agentId, bytes32 indexed modelHash)',
  'event ServiceBillingAudited(uint256 indexed agentId, bytes32 indexed serviceHash, address indexed auditor, address reporter, bytes32 modelHash, uint8 verdict, uint16 faultFlags, uint256 round, uint256 reports, uint256 required)',
  'event UnknownAgentSkipped(uint256 indexed agentId, bytes32 indexed modelHash)',
  'error EpochChanged()',
  'error GateMismatch()',
  'error InvalidAddress()',
  'error InvalidResults()',
  'error InvalidUri()',
  'error InvalidValue()',
  'error NotAuditor()',
  'error OwnableUnauthorizedAccount(address account)',
  'error RewardsDisabled()',
  'error UnknownAgent()',
] as const;

/** `AntseedBillingAudits.BillingVerdict`. */
export const BILLING_VERDICT = { NONE: 0, CLEAN: 1, FAULT: 2, UNDETERMINED: 3 } as const;
export type BillingVerdict = (typeof BILLING_VERDICT)[keyof typeof BILLING_VERDICT];
/** `BillingCodes.CHECK_*`: the check bits; a fault flag is `1 << bit`. */
export const BILLING_CHECK = {
  INPUT_OVERBILL: 0,
  OUTPUT_OVERBILL: 1,
  IMPOSSIBLE_CACHE: 2,
  CLAIM_OVERCHARGE: 3,
  TOKENIZER: 4,
} as const;
export type BillingCheckBit = (typeof BILLING_CHECK)[keyof typeof BILLING_CHECK];
/** Every check bit the contract names, in order. The owner may configure bits 5 to 15 too. */
export const BILLING_CHECK_BITS: readonly BillingCheckBit[] = [0, 1, 2, 3, 4];
/** Most service results one billing audit submission may carry (`AntseedBillingAudits.MAX_RESULTS_PER_AUDIT`). */
export const BILLING_MAX_RESULTS = 256;

export function billingFlag(bit: BillingCheckBit): number {
  return 1 << bit;
}

/** `AntseedBillingAudits.CheckConfig`: penalty 0 on an enabled check makes it observe-only. */
export interface BillingCheckConfig {
  enabled: boolean;
  /** Cut one confirmed fault of this check costs while live, in basis points (0..10,000). */
  penaltyBps: number;
}

/** What a check does on chain: not submittable, recorded only, or penalizing. */
export type BillingCheckMode = 'disabled' | 'observe' | 'penalty';

export function billingCheckMode(config: BillingCheckConfig | undefined): BillingCheckMode {
  if (!config?.enabled) return 'disabled';
  return config.penaltyBps === 0 ? 'observe' : 'penalty';
}

/** A check's config as one short word for logs: `disabled`, `observe` or the penalty (`50%`). */
export function billingCheckLabel(config: BillingCheckConfig | undefined): string {
  const mode = billingCheckMode(config);
  return mode === 'penalty' ? `${config!.penaltyBps / 100}%` : mode;
}

export interface BillingServiceResult {
  agentId: bigint;
  serviceHash: string;
  verdict: BillingVerdict;
  faultFlags: number;
}

export interface BillingSubmitInput {
  /** The current epoch, which the submission is about; it reverts with `EpochChanged` once that has passed. */
  expectedEpoch: bigint;
  modelHash: string;
  evidenceHash: string;
  evidenceUri: string;
  results: readonly BillingServiceResult[];
}

export interface BillingServiceStatus {
  modelHash: string;
  verdict: BillingVerdict;
  /** For a FAULT: the highest penalty among its confirmed checks, frozen when it was confirmed; 0 otherwise. */
  penaltyBps: number;
  faultFlags: number;
  observedFlags: number;
  epoch: bigint;
  validUntilEpoch: bigint;
  updatedAt: bigint;
}

/** `ServiceBillingAudited`: one auditor's report on one seller service. */
export interface ServiceBillingAuditedEvent extends EventPosition {
  agentId: bigint;
  serviceHash: string;
  /** The key that submitted the report. */
  auditor: string;
  /** The auditor's payout address in the audited epoch. Quorums count reporters, so auditors sharing a payout are one. */
  reporter: string;
  modelHash: string;
  verdict: BillingVerdict;
  faultFlags: number;
  /** The service's report round; only reports of the current round count. */
  round: bigint;
  /** Distinct reporters of `verdict` in the epoch and round, this one included; for a FAULT, behind its best-supported check. */
  reports: number;
  /** Reports `verdict` needs to be recorded (for a FAULT, per check). */
  required: number;
}

export class BillingAuditsClient extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, BILLING_AUDITS_ABI);
  }

  async currentEpoch(): Promise<bigint> { return this.readOne<bigint>('currentEpoch'); }
  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  async auditorRegistry(): Promise<string> { return getAddress(await this.readOne<string>('auditorRegistry')); }
  async rewards(): Promise<string> { return getAddress(await this.readOne<string>('rewards')); }
  async identityRegistry(): Promise<string> { return getAddress(await this.readOne<string>('identityRegistry')); }
  async sellerPools(): Promise<string> { return getAddress(await this.readOne<string>('sellerPools')); }
  async requiredRole(): Promise<number> { return Number(await this.readOne('requiredRole')); }
  async enabledChecks(): Promise<number> { return Number(await this.readOne('enabledChecks')); }
  async observeChecks(): Promise<number> { return Number(await this.readOne('observeChecks')); }
  async configRound(): Promise<bigint> { return this.readOne<bigint>('configRound'); }
  async checkConfig(bit: BillingCheckBit): Promise<BillingCheckConfig> {
    const [config] = await this.read('checkConfig', bit);
    return { enabled: Boolean(config[0]), penaltyBps: Number(config[1]) };
  }
  /** Every check bit's config, in bit order. */
  async checkConfigs(): Promise<BillingCheckConfig[]> {
    return Promise.all(BILLING_CHECK_BITS.map((bit) => this.checkConfig(bit)));
  }
  async requiredCleanReports(): Promise<number> { return Number(await this.readOne('requiredCleanReports')); }
  /** Distinct reporters needed behind the same check bit, for every check. */
  async requiredFaultReports(): Promise<number> { return Number(await this.readOne('requiredFaultReports')); }
  async requiredUndeterminedReports(): Promise<number> { return Number(await this.readOne('requiredUndeterminedReports')); }
  async faultReplacementReports(): Promise<number> { return Number(await this.readOne('faultReplacementReports')); }
  async validityEpochs(): Promise<number> { return Number(await this.readOne('validityEpochs')); }
  async reportRound(agentId: number | bigint, serviceHash: string): Promise<bigint> { return this.readOne<bigint>('reportRound', big(agentId), serviceHash); }
  async reportKey(epoch: number | bigint, agentId: number | bigint, serviceHash: string, modelHash: string, round: number | bigint): Promise<string> {
    return this.readOne<string>('reportKey', big(epoch), big(agentId), serviceHash, modelHash, big(round));
  }
  /** The report under `key` of `reporter`: an auditor's payout address (`payoutOfAt`), not its key. */
  async reportOf(key: string, reporter: string): Promise<{ verdict: BillingVerdict; faultFlags: number }> {
    const [verdict, flags] = await this.read('reportOf', key, reporter);
    return { verdict: Number(verdict) as BillingVerdict, faultFlags: Number(flags) };
  }
  /** The check bits the report of `reporter` under `key` flags; 0 without a report. */
  async reportFlagsOf(key: string, reporter: string): Promise<number> { return Number(await this.readOne('reportFlagsOf', key, reporter)); }
  /** Distinct reporters of `verdict` under `key`. */
  async reportCount(key: string, verdict: BillingVerdict): Promise<number> { return Number(await this.readOne('reportCount', key, verdict)); }
  /** Distinct reporters flagging check `bit` under `key`. */
  async faultFlagCount(key: string, bit: BillingCheckBit): Promise<number> { return Number(await this.readOne('faultFlagCount', key, bit)); }
  async serviceStatus(agentId: number | bigint, serviceHash: string): Promise<BillingServiceStatus> {
    const [status] = await this.read('serviceStatus', big(agentId), serviceHash);
    return {
      modelHash: String(status[0]),
      verdict: Number(status[1]) as BillingVerdict,
      penaltyBps: Number(status[2]),
      faultFlags: Number(status[3]),
      observedFlags: Number(status[4]),
      epoch: BigInt(status[5]),
      validUntilEpoch: BigInt(status[6]),
      updatedAt: BigInt(status[7]),
    };
  }
  async liveBillingVerdict(agentId: number | bigint, serviceHash: string): Promise<BillingVerdict> {
    return Number(await this.readOne('liveBillingVerdict', big(agentId), serviceHash)) as BillingVerdict;
  }
  /** Live CLEAN and FAULT services, and the live cut: the sum of the faults' frozen penalties, capped at 10,000. */
  async agentBillingStatus(agentId: number | bigint): Promise<{ cleanCount: number; faultCount: number; penaltyBps: number }> {
    const [clean, faults, penalty] = await this.read('agentBillingStatus', big(agentId));
    return { cleanCount: Number(clean), faultCount: Number(faults), penaltyBps: Number(penalty) };
  }
  async isBillingClean(agentId: number | bigint): Promise<boolean> { return Boolean(await this.readOne('isBillingClean', big(agentId))); }
  async creditsFor(modelHash: string): Promise<bigint> { return this.readOne<bigint>('creditsFor', modelHash); }
  async maxCreditsPerModelPerEpoch(): Promise<number> { return Number(await this.readOne('maxCreditsPerModelPerEpoch')); }
  /** Audits of `modelHash` already credited in `epoch` to `reporter` (an auditor's payout address). */
  async creditedAudits(epoch: number | bigint, reporter: string, modelHash: string): Promise<bigint> {
    return this.readOne<bigint>('creditedAudits', big(epoch), reporter, modelHash);
  }

  /** The call arguments, results sorted as the contract requires. */
  submitArgs(input: BillingSubmitInput): unknown[] {
    return [
      input.expectedEpoch, input.modelHash, input.evidenceHash, input.evidenceUri,
      sortServiceResults(input.results).map((result) => [result.agentId, result.serviceHash, result.verdict, result.faultFlags]),
    ];
  }
  /** `eth_call` of the submission as `from`: throws the revert a send would hit. */
  async simulateSubmit(from: string, input: BillingSubmitInput): Promise<void> {
    await this.simulate(from, 'submitBillingAudit', ...this.submitArgs(input));
  }
  submitBillingAudit(signer: AbstractSigner, input: BillingSubmitInput): Promise<VerificationWriteResult> {
    return this.write(signer, 'submitBillingAudit', ...this.submitArgs(input));
  }
  /** Owner only: moves the module to another auditor registry on the same emissions gate; open reports stop counting. */
  setAuditorRegistry(signer: AbstractSigner, newRegistry: string): Promise<VerificationWriteResult> {
    return this.write(signer, 'setAuditorRegistry', newRegistry);
  }

  async queryServiceBillingAudits(filter: { agentId?: bigint; serviceHash?: string; auditor?: string } = {}, fromBlock?: number, toBlock: number | 'latest' = 'latest'): Promise<ServiceBillingAuditedEvent[]> {
    const logs = await this.queryEvents('ServiceBillingAudited', [filter.agentId ?? null, filter.serviceHash ?? null, filter.auditor ?? null], fromBlock, toBlock);
    return logs.map((log) => ({
      agentId: BigInt(log.args[0]),
      serviceHash: String(log.args[1]),
      auditor: getAddress(String(log.args[2])),
      reporter: getAddress(String(log.args[3])),
      modelHash: String(log.args[4]),
      verdict: Number(log.args[5]) as BillingVerdict,
      faultFlags: Number(log.args[6]),
      round: BigInt(log.args[7]),
      reports: Number(log.args[8]),
      required: Number(log.args[9]),
      ...positionOf(log),
    }));
  }

  /** `AuditorRegistrySet` logs in block/log order; each swap resets open rounds, as on KBF V2. */
  async queryAuditorRegistrySet(fromBlock?: number, toBlock: number | 'latest' = 'latest'): Promise<AuditorRegistrySetEvent[]> {
    const logs = await this.queryEvents('AuditorRegistrySet', [], fromBlock, toBlock);
    return logs.map((log) => ({ auditorRegistry: getAddress(String(log.args[0])), ...positionOf(log) }));
  }

  async queryBillingModelAudits(filter: { modelHash?: string; auditor?: string; epoch?: bigint } = {}, fromBlock?: number, toBlock: number | 'latest' = 'latest'): Promise<ModelAuditedEvent[]> {
    const logs = await this.queryEvents('BillingModelAudited', [filter.modelHash ?? null, filter.auditor ?? null, filter.epoch ?? null], fromBlock, toBlock);
    return logs.map((log) => ({
      modelHash: String(log.args[0]),
      auditor: getAddress(String(log.args[1])),
      epoch: BigInt(log.args[2]),
      evidenceHash: String(log.args[3]),
      evidenceUri: String(log.args[4]),
      resultCount: Number(log.args[5]),
      ...positionOf(log),
    }));
  }
}
