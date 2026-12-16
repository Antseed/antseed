import { getAddress, type AbstractSigner } from 'ethers';
import { VerificationContractClient, big, compareHex, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedKbfAuditsV2`: model audits (is the seller serving the model it names). An auditor with the
 * KBF role submits one model's results for the CURRENT epoch only (`EpochChanged` otherwise, no grace).
 * A DIFF names the model tests that flagged it (`checks`, bits of `KBF_V2_CHECK`, only enabled ones) and
 * is confirmed once `requiredReports(DIFF)` distinct auditors flag the same check in the same report round;
 * the round moves with any role removal (`revocationNonce`) and any check change (`configRound`). Credits go to the auditor's payout for the epoch.
 * A result for an agent owned by the auditor or by its payout is skipped (`SelfAuditSkipped`) without reverting the batch.
 */
export const KBF_AUDITS_V2_ABI = [
  'function auditorRegistry() view returns (address)',
  'function bonusBpsPerSame() view returns (uint16)',
  'function buyerPenaltyShareBps() view returns (uint16)',
  'function checkEnabled(uint8 checkBit) view returns (bool)',
  'function checkReports(bytes32 key, uint8 checkBit) view returns (uint256)',
  'function configRound() view returns (uint64)',
  'function creditedAudits(uint256 epoch, address auditor, bytes32 modelHash) view returns (uint256 audits)',
  'function creditsFor(bytes32 modelHash) view returns (uint256)',
  'function creditsPerAudit() view returns (uint32)',
  'function currentEpoch() view returns (uint256)',
  'function diffReplacementReports() view returns (uint8)',
  'function emissionsGate() view returns (address)',
  'function enabledChecks() view returns (uint16)',
  'function identityRegistry() view returns (address)',
  'function isModelVerified(uint256 agentId) view returns (bool)',
  'function liveEffect(uint256 agentId) view returns ((uint16 sellerCapBps, uint16 buyerCapBps, uint16 sellerBonusBps, uint16 buyerBonusBps, uint8 flags))',
  'function liveModelVerdict(uint256 agentId, bytes32 serviceHash) view returns (uint8)',
  'function MAX_EVIDENCE_URI_BYTES() view returns (uint256)',
  'function MAX_RESULTS_PER_AUDIT() view returns (uint256)',
  'function MAX_VALIDITY_EPOCHS() view returns (uint8)',
  'function maxBonusBps() view returns (uint16)',
  'function maxCreditsPerModelPerEpoch() view returns (uint32)',
  'function modelCreditsPerAudit(bytes32 modelHash) view returns (uint32 credits)',
  'function modelStatus(uint256 agentId) view returns (uint32 sameCount, uint32 diffCount)',
  'function penaltyBpsPerDiffSq() view returns (uint16)',
  'function penaltyBpsPerUndeterminedSq() view returns (uint16)',
  'function reportChecksOf(bytes32 key, address auditor) view returns (uint16)',
  'function reportCount(bytes32 key, uint8 verdict) view returns (uint256)',
  'function reportKey(uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash, uint256 round) pure returns (bytes32)',
  'function reportOf(bytes32 key, address auditor) view returns (uint8)',
  'function reportRound(uint256 agentId, bytes32 serviceHash) view returns (uint256)',
  'function requiredReports(uint8 verdict) view returns (uint8 reports)',
  'function requiredRole() view returns (uint32)',
  'function rewards() view returns (address)',
  'function sellerPools() view returns (address)',
  'function serviceStatus(uint256 agentId, bytes32 serviceHash) view returns ((bytes32 modelHash, uint8 verdict, uint64 epoch, uint64 validUntilEpoch, uint64 updatedAt, uint16 diffChecks))',
  'function submitModelAudit(uint256 expectedEpoch, bytes32 modelHash, bytes32 evidenceHash, string evidenceUri, (uint256 agentId, bytes32 serviceHash, uint8 verdict, uint16 checks)[] serviceResults)',
  'function undeterminedCount(uint256 agentId) view returns (uint32)',
  'function validityEpochs() view returns (uint8)',
  'function verificationRegistry() view returns (address)',
  'event AuditCredited(uint256 indexed epoch, address indexed recipient, bytes32 indexed modelHash, uint256 requested, uint256 credited)',
  'event CheckSet(uint8 indexed checkBit, bool enabled, uint64 configRound)',
  'event CreditsPerAuditSet(uint32 credits)',
  'event DiffReplacementReportsSet(uint8 reports)',
  'event EffectParamsSet(uint16 bonusBpsPerSame, uint16 maxBonusBps, uint16 penaltyBpsPerDiffSq, uint16 buyerPenaltyShareBps)',
  'event MaxCreditsPerModelPerEpochSet(uint32 maxCredits)',
  'event ModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)',
  'event ModelCreditsPerAuditSet(bytes32 indexed modelHash, uint32 credits)',
  'event ModelServiceCleared(uint256 indexed agentId, bytes32 indexed serviceHash, uint256 epoch, uint256 clears)',
  'event ModelServiceStatusChanged(uint256 indexed agentId, bytes32 indexed serviceHash, bytes32 modelHash, uint8 previous, uint8 current, uint16 diffChecks, uint256 epoch, uint64 validUntilEpoch)',
  'event ModelStatusChanged(uint256 indexed agentId, uint32 sameCount, uint32 diffCount)',
  'event RequiredReportsSet(uint8 indexed verdict, uint8 reports)',
  'event SelfAuditSkipped(uint256 indexed agentId, bytes32 indexed modelHash)',
  'event ServiceAudited(uint256 indexed agentId, bytes32 indexed serviceHash, address indexed auditor, bytes32 modelHash, uint8 verdict, uint16 checks, uint256 round, uint256 reports, uint256 required)',
  'event UndeterminedPenaltySet(uint16 penaltyBpsPerUndeterminedSq)',
  'event UnknownAgentSkipped(uint256 indexed agentId, bytes32 indexed modelHash)',
  'event ValidityEpochsSet(uint8 validityEpochs)',
  'event VerificationRegistrySet(address indexed verificationRegistry)',
  'error EpochChanged()',
  'error GateMismatch()',
  'error InvalidAddress()',
  'error InvalidResults()',
  'error InvalidUri()',
  'error InvalidValue()',
  'error NotAuditor()',
  'error UnknownAgent()',
] as const;

/** `AntseedKbfAuditsV2.ModelVerdict`. */
export const KBF_V2_VERDICT = { NONE: 0, SAME: 1, DIFF: 2, UNDETERMINED: 3 } as const;
export type KbfV2Verdict = (typeof KBF_V2_VERDICT)[keyof typeof KBF_V2_VERDICT];
/** `AntseedKbfAuditsV2.MAX_RESULTS_PER_AUDIT`. */
export const KBF_V2_MAX_RESULTS = 256;
/** `ModelCheckCodes`: the model tests a DIFF names, by check bit. Bits 3..15 are free for later tests. */
export const KBF_V2_CHECK = { QUESTIONS: 0, TOKENIZER: 1, RANDOMNESS: 2 } as const;
export type KbfV2CheckBit = (typeof KBF_V2_CHECK)[keyof typeof KBF_V2_CHECK];
/** The check bits in use, in bit order. */
export const KBF_V2_CHECK_BITS: readonly KbfV2CheckBit[] = [KBF_V2_CHECK.QUESTIONS, KBF_V2_CHECK.TOKENIZER, KBF_V2_CHECK.RANDOMNESS];
export function kbfV2CheckFlag(bit: KbfV2CheckBit): number { return 1 << bit; }

/** `checks`: for a DIFF, the enabled check bits that flagged it (at least one); 0 for any other verdict. */
export interface KbfV2ServiceResult {
  agentId: bigint;
  serviceHash: string;
  verdict: KbfV2Verdict;
  checks: number;
}

export interface KbfV2SubmitInput {
  expectedEpoch: bigint;
  modelHash: string;
  evidenceHash: string;
  evidenceUri: string;
  results: readonly KbfV2ServiceResult[];
}

/** `serviceStatus`: field order differs from M003's results layer (epoch before validUntilEpoch, updatedAt last). */
export interface KbfV2ServiceStatus {
  modelHash: string;
  verdict: KbfV2Verdict;
  epoch: bigint;
  validUntilEpoch: bigint;
  updatedAt: bigint;
  /** The checks that confirmed a DIFF; 0 for any other verdict. */
  diffChecks: number;
}

export interface KbfV2ServiceAuditedEvent {
  agentId: bigint;
  serviceHash: string;
  auditor: string;
  modelHash: string;
  verdict: KbfV2Verdict;
  /** The check bits a DIFF names; 0 otherwise. */
  checks: number;
  round: bigint;
  reports: number;
  required: number;
  blockNumber: number;
  logIndex: number;
  transactionHash: string;
}

/** `ModelAudited` (KBF V2) and `BillingModelAudited`: one per submission, naming its evidence. */
export interface V2ModelAuditedEvent {
  modelHash: string;
  auditor: string;
  epoch: bigint;
  evidenceHash: string;
  evidenceUri: string;
  resultCount: number;
  blockNumber: number;
  logIndex: number;
  transactionHash: string;
}

/** Decodes a `ModelAudited`-shaped log (KBF V2 and billing share the layout). */
export function modelAuditedOf(log: { args: { [index: number]: unknown }; blockNumber: number; index: number; transactionHash: string }): V2ModelAuditedEvent {
  return {
    modelHash: String(log.args[0]),
    auditor: getAddress(String(log.args[1])),
    epoch: BigInt(log.args[2] as bigint),
    evidenceHash: String(log.args[3]),
    evidenceUri: String(log.args[4]),
    resultCount: Number(log.args[5]),
    blockNumber: log.blockNumber,
    logIndex: log.index,
    transactionHash: log.transactionHash,
  };
}

/** Strictly ascending (agentId, serviceHash), as both paid modules require. */
export function sortByAgentAndService<T extends { agentId: bigint; serviceHash: string }>(results: readonly T[]): T[] {
  return [...results].sort((a, b) => (a.agentId !== b.agentId ? (a.agentId < b.agentId ? -1 : 1) : compareHex(a.serviceHash, b.serviceHash)));
}

export class KbfAuditsV2Client extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, KBF_AUDITS_V2_ABI);
  }

  async currentEpoch(): Promise<bigint> { return this.readOne<bigint>('currentEpoch'); }
  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  async auditorRegistry(): Promise<string> { return getAddress(await this.readOne<string>('auditorRegistry')); }
  async verificationRegistry(): Promise<string> { return getAddress(await this.readOne<string>('verificationRegistry')); }
  async rewards(): Promise<string> { return getAddress(await this.readOne<string>('rewards')); }
  async sellerPools(): Promise<string> { return getAddress(await this.readOne<string>('sellerPools')); }
  async identityRegistry(): Promise<string> { return getAddress(await this.readOne<string>('identityRegistry')); }
  async requiredRole(): Promise<number> { return Number(await this.readOne('requiredRole')); }
  async requiredReports(verdict: KbfV2Verdict): Promise<number> { return Number(await this.readOne('requiredReports', verdict)); }
  async diffReplacementReports(): Promise<number> { return Number(await this.readOne('diffReplacementReports')); }
  async validityEpochs(): Promise<number> { return Number(await this.readOne('validityEpochs')); }
  /** The check bits a DIFF may name. */
  async enabledChecks(): Promise<number> { return Number(await this.readOne('enabledChecks')); }
  async checkEnabled(bit: number): Promise<boolean> { return Boolean(await this.readOne('checkEnabled', bit)); }
  async configRound(): Promise<bigint> { return this.readOne<bigint>('configRound'); }
  /** The checks the DIFF of `auditor` under `key` names (0 for any other report). */
  async reportChecksOf(key: string, auditor: string): Promise<number> { return Number(await this.readOne('reportChecksOf', key, auditor)); }
  /** Distinct auditors flagging check `bit` under `key`. */
  async checkReports(key: string, bit: number): Promise<number> { return Number(await this.readOne('checkReports', key, bit)); }
  /** The service's current report round (reads `revocationNonce` live). */
  async reportRound(agentId: number | bigint, serviceHash: string): Promise<bigint> {
    return this.readOne<bigint>('reportRound', big(agentId), serviceHash);
  }
  async reportKey(epoch: number | bigint, agentId: number | bigint, serviceHash: string, modelHash: string, round: number | bigint): Promise<string> {
    return this.readOne<string>('reportKey', big(epoch), big(agentId), serviceHash, modelHash, big(round));
  }
  async reportOf(key: string, auditor: string): Promise<KbfV2Verdict> { return Number(await this.readOne('reportOf', key, auditor)) as KbfV2Verdict; }
  async reportCount(key: string, verdict: KbfV2Verdict): Promise<number> { return Number(await this.readOne('reportCount', key, verdict)); }
  async serviceStatus(agentId: number | bigint, serviceHash: string): Promise<KbfV2ServiceStatus> {
    const [status] = await this.read('serviceStatus', big(agentId), serviceHash);
    return {
      modelHash: String(status[0]),
      verdict: Number(status[1]) as KbfV2Verdict,
      epoch: BigInt(status[2]),
      validUntilEpoch: BigInt(status[3]),
      updatedAt: BigInt(status[4]),
      diffChecks: Number(status[5]),
    };
  }
  async liveModelVerdict(agentId: number | bigint, serviceHash: string): Promise<KbfV2Verdict> {
    return Number(await this.readOne('liveModelVerdict', big(agentId), serviceHash)) as KbfV2Verdict;
  }
  async modelStatus(agentId: number | bigint): Promise<{ sameCount: number; diffCount: number }> {
    const [same, diff] = await this.read('modelStatus', big(agentId));
    return { sameCount: Number(same), diffCount: Number(diff) };
  }
  async undeterminedCount(agentId: number | bigint): Promise<number> {
    return Number(await this.readOne('undeterminedCount', big(agentId)));
  }
  async penaltyBpsPerUndeterminedSq(): Promise<number> {
    return Number(await this.readOne('penaltyBpsPerUndeterminedSq'));
  }
  async isModelVerified(agentId: number | bigint): Promise<boolean> { return Boolean(await this.readOne('isModelVerified', big(agentId))); }
  async creditsFor(modelHash: string): Promise<bigint> { return this.readOne<bigint>('creditsFor', modelHash); }
  async creditedAudits(epoch: number | bigint, auditor: string, modelHash: string): Promise<bigint> {
    return this.readOne<bigint>('creditedAudits', big(epoch), auditor, modelHash);
  }

  /** The call arguments, results sorted as the contract requires. */
  submitArgs(input: KbfV2SubmitInput): unknown[] {
    return [
      input.expectedEpoch, input.modelHash, input.evidenceHash, input.evidenceUri,
      sortByAgentAndService(input.results).map((result) => [result.agentId, result.serviceHash, result.verdict, result.checks]),
    ];
  }
  /** `eth_call` of the submission as `from`: throws the revert a send would hit. */
  async simulateSubmit(from: string, input: KbfV2SubmitInput): Promise<void> {
    await this.simulate(from, 'submitModelAudit', ...this.submitArgs(input));
  }
  submitModelAudit(signer: AbstractSigner, input: KbfV2SubmitInput): Promise<VerificationWriteResult> {
    return this.write(signer, 'submitModelAudit', ...this.submitArgs(input));
  }

  async queryServiceAudits(filter: { agentId?: bigint; serviceHash?: string; auditor?: string } = {}, fromBlock?: number, toBlock: number | 'latest' = 'latest'): Promise<KbfV2ServiceAuditedEvent[]> {
    const logs = await this.queryEvents('ServiceAudited', [filter.agentId ?? null, filter.serviceHash ?? null, filter.auditor ?? null], fromBlock, toBlock);
    return logs.map((log) => ({
      agentId: BigInt(log.args[0]),
      serviceHash: String(log.args[1]),
      auditor: getAddress(String(log.args[2])),
      modelHash: String(log.args[3]),
      verdict: Number(log.args[4]) as KbfV2Verdict,
      checks: Number(log.args[5]),
      round: BigInt(log.args[6]),
      reports: Number(log.args[7]),
      required: Number(log.args[8]),
      blockNumber: log.blockNumber,
      logIndex: log.index,
      transactionHash: log.transactionHash,
    }));
  }

  async queryModelAudits(filter: { modelHash?: string; auditor?: string; epoch?: bigint } = {}, fromBlock?: number, toBlock: number | 'latest' = 'latest'): Promise<V2ModelAuditedEvent[]> {
    const logs = await this.queryEvents('ModelAudited', [filter.modelHash ?? null, filter.auditor ?? null, filter.epoch ?? null], fromBlock, toBlock);
    return logs.map(modelAuditedOf);
  }
}
