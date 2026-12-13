import { getAddress, type AbstractSigner } from 'ethers';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';
import { modelAuditedOf, sortByAgentAndService, type V2ModelAuditedEvent } from './kbf-audits-v2-client.js';

/**
 * `AntseedBillingAudits`: billing audits (does the seller bill what it served at the price it signed).
 * One result per (agent, service) with a verdict and a mask of check bits. Each bit has a severity
 * (`checkSeverity`); a penalizing bit is confirmed once `categoryConfig(severity).requiredReports`
 * auditors flag that bit in the same round, an OBSERVE bit is recorded on one report and never
 * penalizes. Unlike KBF, an audited epoch may still be submitted during the registry's grace
 * (`isAuditWindowOpen`), and role, payout and revocation nonce are read at the audited epoch.
 *
 * Rules a batch must meet or it reverts whole (`InvalidResults`): a FAULT carries a non-zero mask of
 * enabled (non-DISABLED) bits; a CLEAN or UNDETERMINED carries only OBSERVE bits; results strictly
 * ascending by (agentId, serviceHash), 1 to 256 of them.
 */
export const BILLING_AUDITS_ABI = [
  'function agentBillingStatus(uint256 agentId) view returns (uint32 cleanCount, uint32 minorFaultCount, uint32 severeFaultCount, uint32 criticalFaultCount)',
  'function auditorRegistry() view returns (address)',
  'function categoryConfig(uint8 category) view returns ((uint8 requiredReports, uint16 penaltyBpsPerFaultSq, bool cutsClaim, bool setsFaultFlag))',
  'function checkSeverity(uint8 checkBit) view returns (uint8)',
  'function configRound() view returns (uint64)',
  'function creditedAudits(uint256 epoch, address auditor, bytes32 modelHash) view returns (uint256 audits)',
  'function creditsFor(bytes32 modelHash) view returns (uint256)',
  'function creditsPerAudit() view returns (uint32)',
  'function currentEpoch() view returns (uint256)',
  'function disqualifiesStandingAt(uint256, uint256) view returns (bool)',
  'function emissionsGate() view returns (address)',
  'function enabledChecks() view returns (uint16)',
  'function epochEffect(uint256 agentId, uint256 epoch) view returns ((uint16 sellerCapBps, uint16 buyerCapBps, uint16 sellerBonusBps, uint16 buyerBonusBps, uint8 flags))',
  'function epochFault(uint256 epoch, uint256 agentId) view returns ((uint32 minorCount, uint32 severeCount, uint32 criticalCount, uint16 sellerCapBps))',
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
  'function MIN_VALIDITY_EPOCHS() view returns (uint8)',
  'function modelCreditsPerAudit(bytes32 modelHash) view returns (uint32 credits)',
  'function observeChecks() view returns (uint16)',
  'function reportCount(bytes32 key, uint8 verdict) view returns (uint256)',
  'function reportKey(uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash, uint256 round) pure returns (bytes32)',
  'function reportOf(bytes32 key, address auditor) view returns (uint8 verdict, uint16 faultFlags)',
  'function reportRound(uint256 agentId, bytes32 serviceHash) view returns (uint256)',
  'function reportRoundAt(uint256 epoch, uint256 agentId, bytes32 serviceHash) view returns (uint256)',
  'function requiredCleanReports() view returns (uint8)',
  'function requiredRole() view returns (uint32)',
  'function requiredUndeterminedReports() view returns (uint8)',
  'function rewards() view returns (address)',
  'function sellerPools() view returns (address)',
  'function serviceStatus(uint256 agentId, bytes32 serviceHash) view returns ((bytes32 modelHash, uint8 verdict, uint8 severity, uint16 faultFlags, uint16 observedFlags, uint64 epoch, uint64 validUntilEpoch, uint64 updatedAt))',
  'function submitBillingAudit(uint256 auditedEpoch, bytes32 modelHash, bytes32 evidenceHash, string evidenceUri, (uint256 agentId, bytes32 serviceHash, uint8 verdict, uint16 faultFlags)[] serviceResults)',
  'function validityEpochs() view returns (uint8)',
  'function verificationRegistry() view returns (address)',
  'event AuditCredited(uint256 indexed epoch, address indexed recipient, bytes32 indexed modelHash, uint256 requested, uint256 credited)',
  'event BillingCheckObserved(uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, bytes32 modelHash, uint16 observedFlags)',
  'event BillingModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)',
  'event BillingServiceCleared(uint256 indexed agentId, bytes32 indexed serviceHash, uint256 epoch, uint256 roundNonce)',
  'event BillingServiceStatusChanged(uint256 indexed agentId, bytes32 indexed serviceHash, bytes32 modelHash, uint8 verdict, uint8 previous, uint8 severity, uint16 faultFlags, uint64 validUntilEpoch)',
  'event CategoryConfigSet(uint8 indexed category, (uint8 requiredReports, uint16 penaltyBpsPerFaultSq, bool cutsClaim, bool setsFaultFlag) config)',
  'event CheckSeveritySet(uint8 indexed checkBit, uint8 severity, uint64 configRound)',
  'event CreditsPerAuditSet(uint32 credits)',
  'event EpochFaultCleared(uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, (uint32 minorCount, uint32 severeCount, uint32 criticalCount, uint16 sellerCapBps) fault)',
  'event EpochFaultRecorded(uint256 indexed epoch, uint256 indexed agentId, bytes32 indexed serviceHash, uint8 severity, (uint32 minorCount, uint32 severeCount, uint32 criticalCount, uint16 sellerCapBps) fault)',
  'event MaxCreditsPerModelPerEpochSet(uint32 maxCredits)',
  'event ModelCreditsPerAuditSet(bytes32 indexed modelHash, uint32 credits)',
  'event ReportParamsSet(uint8 requiredCleanReports, uint8 requiredUndeterminedReports, uint8 faultReplacementReports, uint8 validityEpochs)',
  'event ServiceBillingAudited(uint256 indexed agentId, bytes32 indexed serviceHash, address indexed auditor, bytes32 modelHash, uint8 verdict, uint16 faultFlags, uint256 round, uint256 reports, uint256 required)',
  'event UnknownAgentSkipped(uint256 indexed agentId, bytes32 indexed modelHash)',
  'event VerificationRegistrySet(address indexed verificationRegistry)',
  'error EpochClosed()',
  'error EpochFinal()',
  'error GateMismatch()',
  'error InvalidAddress()',
  'error InvalidResults()',
  'error InvalidUri()',
  'error InvalidValue()',
  'error NotAuditor()',
  'error SelfAudit()',
  'error UnknownAgent()',
] as const;

/** `AntseedBillingAudits.BillingVerdict`. */
export const BILLING_VERDICT = { NONE: 0, CLEAN: 1, FAULT: 2, UNDETERMINED: 3 } as const;
export type BillingVerdict = (typeof BILLING_VERDICT)[keyof typeof BILLING_VERDICT];
/** `AntseedBillingAudits.Severity`. */
export const BILLING_SEVERITY = { DISABLED: 0, OBSERVE: 1, MINOR: 2, SEVERE: 3, CRITICAL: 4 } as const;
export type BillingSeverity = (typeof BILLING_SEVERITY)[keyof typeof BILLING_SEVERITY];
/** `BillingCodes.CHECK_*`: the check bits; a fault flag is `1 << bit`. */
export const BILLING_CHECK = {
  INPUT_OVERBILL: 0,
  OUTPUT_OVERBILL: 1,
  IMPOSSIBLE_CACHE: 2,
  CLAIM_OVERCHARGE: 3,
  EXCESSIVE_PRICE: 4,
} as const;
export type BillingCheckBit = (typeof BILLING_CHECK)[keyof typeof BILLING_CHECK];
/** Every check bit the contract defines, in order. */
export const BILLING_CHECK_BITS: readonly BillingCheckBit[] = [0, 1, 2, 3, 4];
export const BILLING_MAX_RESULTS = 256;

export function billingFlag(bit: BillingCheckBit): number {
  return 1 << bit;
}

export function billingSeverityName(severity: number): keyof typeof BILLING_SEVERITY {
  const entry = Object.entries(BILLING_SEVERITY).find(([, value]) => value === severity);
  if (!entry) throw new Error(`unknown billing severity ${severity}`);
  return entry[0] as keyof typeof BILLING_SEVERITY;
}

export interface BillingServiceResult {
  agentId: bigint;
  serviceHash: string;
  verdict: BillingVerdict;
  faultFlags: number;
}

export interface BillingSubmitInput {
  auditedEpoch: bigint;
  modelHash: string;
  evidenceHash: string;
  evidenceUri: string;
  results: readonly BillingServiceResult[];
}

export interface BillingServiceStatus {
  modelHash: string;
  verdict: BillingVerdict;
  severity: BillingSeverity;
  faultFlags: number;
  observedFlags: number;
  epoch: bigint;
  validUntilEpoch: bigint;
  updatedAt: bigint;
}

export interface BillingCategoryConfig {
  requiredReports: number;
  penaltyBpsPerFaultSq: number;
  cutsClaim: boolean;
  setsFaultFlag: boolean;
}

export interface ServiceBillingAuditedEvent {
  agentId: bigint;
  serviceHash: string;
  auditor: string;
  modelHash: string;
  verdict: BillingVerdict;
  faultFlags: number;
  round: bigint;
  reports: number;
  required: number;
  blockNumber: number;
  logIndex: number;
  transactionHash: string;
}

export class BillingAuditsClient extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, BILLING_AUDITS_ABI);
  }

  async currentEpoch(): Promise<bigint> { return this.readOne<bigint>('currentEpoch'); }
  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  async auditorRegistry(): Promise<string> { return getAddress(await this.readOne<string>('auditorRegistry')); }
  async verificationRegistry(): Promise<string> { return getAddress(await this.readOne<string>('verificationRegistry')); }
  async rewards(): Promise<string> { return getAddress(await this.readOne<string>('rewards')); }
  async identityRegistry(): Promise<string> { return getAddress(await this.readOne<string>('identityRegistry')); }
  async sellerPools(): Promise<string> { return getAddress(await this.readOne<string>('sellerPools')); }
  async requiredRole(): Promise<number> { return Number(await this.readOne('requiredRole')); }
  async enabledChecks(): Promise<number> { return Number(await this.readOne('enabledChecks')); }
  async observeChecks(): Promise<number> { return Number(await this.readOne('observeChecks')); }
  async configRound(): Promise<bigint> { return this.readOne<bigint>('configRound'); }
  async checkSeverity(bit: BillingCheckBit): Promise<BillingSeverity> { return Number(await this.readOne('checkSeverity', bit)) as BillingSeverity; }
  /** Every check bit's severity, in bit order. */
  async checkSeverities(): Promise<BillingSeverity[]> {
    return Promise.all(BILLING_CHECK_BITS.map((bit) => this.checkSeverity(bit)));
  }
  async categoryConfig(severity: BillingSeverity): Promise<BillingCategoryConfig> {
    const [config] = await this.read('categoryConfig', severity);
    return { requiredReports: Number(config[0]), penaltyBpsPerFaultSq: Number(config[1]), cutsClaim: Boolean(config[2]), setsFaultFlag: Boolean(config[3]) };
  }
  async requiredCleanReports(): Promise<number> { return Number(await this.readOne('requiredCleanReports')); }
  async requiredUndeterminedReports(): Promise<number> { return Number(await this.readOne('requiredUndeterminedReports')); }
  async faultReplacementReports(): Promise<number> { return Number(await this.readOne('faultReplacementReports')); }
  async validityEpochs(): Promise<number> { return Number(await this.readOne('validityEpochs')); }
  async reportRound(agentId: number | bigint, serviceHash: string): Promise<bigint> { return this.readOne<bigint>('reportRound', big(agentId), serviceHash); }
  /** The report round of a service for an audited epoch (the revocation nonce at that epoch). */
  async reportRoundAt(epoch: number | bigint, agentId: number | bigint, serviceHash: string): Promise<bigint> {
    return this.readOne<bigint>('reportRoundAt', big(epoch), big(agentId), serviceHash);
  }
  async reportKey(epoch: number | bigint, agentId: number | bigint, serviceHash: string, modelHash: string, round: number | bigint): Promise<string> {
    return this.readOne<string>('reportKey', big(epoch), big(agentId), serviceHash, modelHash, big(round));
  }
  async reportOf(key: string, auditor: string): Promise<{ verdict: BillingVerdict; faultFlags: number }> {
    const [verdict, flags] = await this.read('reportOf', key, auditor);
    return { verdict: Number(verdict) as BillingVerdict, faultFlags: Number(flags) };
  }
  async reportCount(key: string, verdict: BillingVerdict): Promise<number> { return Number(await this.readOne('reportCount', key, verdict)); }
  async faultFlagCount(key: string, bit: BillingCheckBit): Promise<number> { return Number(await this.readOne('faultFlagCount', key, bit)); }
  async serviceStatus(agentId: number | bigint, serviceHash: string): Promise<BillingServiceStatus> {
    const [status] = await this.read('serviceStatus', big(agentId), serviceHash);
    return {
      modelHash: String(status[0]),
      verdict: Number(status[1]) as BillingVerdict,
      severity: Number(status[2]) as BillingSeverity,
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
  async agentBillingStatus(agentId: number | bigint): Promise<{ cleanCount: number; minorFaultCount: number; severeFaultCount: number; criticalFaultCount: number }> {
    const [clean, minor, severe, critical] = await this.read('agentBillingStatus', big(agentId));
    return { cleanCount: Number(clean), minorFaultCount: Number(minor), severeFaultCount: Number(severe), criticalFaultCount: Number(critical) };
  }
  async isBillingClean(agentId: number | bigint): Promise<boolean> { return Boolean(await this.readOne('isBillingClean', big(agentId))); }
  async epochFault(epoch: number | bigint, agentId: number | bigint): Promise<{ minorCount: number; severeCount: number; criticalCount: number; sellerCapBps: number }> {
    const [fault] = await this.read('epochFault', big(epoch), big(agentId));
    return { minorCount: Number(fault[0]), severeCount: Number(fault[1]), criticalCount: Number(fault[2]), sellerCapBps: Number(fault[3]) };
  }
  async creditsFor(modelHash: string): Promise<bigint> { return this.readOne<bigint>('creditsFor', modelHash); }
  async creditedAudits(epoch: number | bigint, auditor: string, modelHash: string): Promise<bigint> {
    return this.readOne<bigint>('creditedAudits', big(epoch), auditor, modelHash);
  }

  submitArgs(input: BillingSubmitInput): unknown[] {
    return [
      input.auditedEpoch, input.modelHash, input.evidenceHash, input.evidenceUri,
      sortByAgentAndService(input.results).map((result) => [result.agentId, result.serviceHash, result.verdict, result.faultFlags]),
    ];
  }
  async simulateSubmit(from: string, input: BillingSubmitInput): Promise<void> {
    await this.simulate(from, 'submitBillingAudit', ...this.submitArgs(input));
  }
  submitBillingAudit(signer: AbstractSigner, input: BillingSubmitInput): Promise<VerificationWriteResult> {
    return this.write(signer, 'submitBillingAudit', ...this.submitArgs(input));
  }

  async queryServiceBillingAudits(filter: { agentId?: bigint; serviceHash?: string; auditor?: string } = {}, fromBlock?: number, toBlock: number | 'latest' = 'latest'): Promise<ServiceBillingAuditedEvent[]> {
    const logs = await this.queryEvents('ServiceBillingAudited', [filter.agentId ?? null, filter.serviceHash ?? null, filter.auditor ?? null], fromBlock, toBlock);
    return logs.map((log) => ({
      agentId: BigInt(log.args[0]),
      serviceHash: String(log.args[1]),
      auditor: getAddress(String(log.args[2])),
      modelHash: String(log.args[3]),
      verdict: Number(log.args[4]) as BillingVerdict,
      faultFlags: Number(log.args[5]),
      round: BigInt(log.args[6]),
      reports: Number(log.args[7]),
      required: Number(log.args[8]),
      blockNumber: log.blockNumber,
      logIndex: log.index,
      transactionHash: log.transactionHash,
    }));
  }

  async queryBillingModelAudits(filter: { modelHash?: string; auditor?: string; epoch?: bigint } = {}, fromBlock?: number, toBlock: number | 'latest' = 'latest'): Promise<V2ModelAuditedEvent[]> {
    const logs = await this.queryEvents('BillingModelAudited', [filter.modelHash ?? null, filter.auditor ?? null, filter.epoch ?? null], fromBlock, toBlock);
    return logs.map(modelAuditedOf);
  }
}
