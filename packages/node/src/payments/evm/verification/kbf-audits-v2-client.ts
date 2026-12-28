import { getAddress, type AbstractSigner, type EventLog } from 'ethers';
import {
  sortServiceResults,
  type EventPosition,
  type ModelAuditedEvent,
  type ServiceAuditedEvent,
  type ServiceResultInput,
  type VerifierVerdict,
} from './common.js';
import type { SignedModelAudit } from './signed-audits.js';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedKbfAuditsV2`: model audits (is the seller serving the model it names). An auditor with the KBF role
 * submits one model's results for the CURRENT epoch only (`EpochChanged` otherwise, no grace). A DIFF names
 * the model tests that flagged it (`checks`, bits of `KBF_V2_CHECK`) and is recorded once
 * `requiredReports(DIFF)` distinct reporters flag the same check in the same report round.
 *
 * A reporter is an auditor's payout address in the epoch, not its key: reports, quorums and credit caps count
 * payouts, so auditors that share one are one reporter. A result for an agent owned by the auditor, by its payout
 * or by another address with the same payout is skipped (`SelfAuditSkipped`) without reverting the batch.
 */
export const KBF_AUDITS_V2_ABI = [
  'function auditorRegistry() view returns (address)',
  'function bonusBpsPerSame() view returns (uint16)',
  'function CHECK_COUNT() view returns (uint8)',
  'function checkReports(bytes32 key, uint8 checkBit) view returns (uint256)',
  'function creditedAudits(uint256 epoch, address reporter, bytes32 modelHash) view returns (uint256 audits)',
  'function creditsFor(bytes32 modelHash) view returns (uint256)',
  'function creditsPerAudit() view returns (uint32)',
  'function currentEpoch() view returns (uint256)',
  'function diffReplacementReports() view returns (uint8)',
  'function emissionsGate() view returns (address)',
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
  'function reportChecksOf(bytes32 key, address reporter) view returns (uint16)',
  'function reportCount(bytes32 key, uint8 verdict) view returns (uint256)',
  'function reportKey(uint256 epoch, uint256 agentId, bytes32 serviceHash, bytes32 modelHash, uint256 round) pure returns (bytes32)',
  'function reportOf(bytes32 key, address reporter) view returns (uint8)',
  'function reportRound(uint256 agentId, bytes32 serviceHash) view returns (uint256)',
  'function requiredReports(uint8 verdict) view returns (uint8 reports)',
  'function requiredRole() view returns (uint32)',
  'function rewards() view returns (address)',
  'function sellerPools() view returns (address)',
  'function serviceStatus(uint256 agentId, bytes32 serviceHash) view returns ((bytes32 modelHash, uint8 verdict, uint64 epoch, uint64 validUntilEpoch, uint64 updatedAt, uint16 diffChecks))',
  'function setAuditorRegistry(address newRegistry)',
  'function submitModelAudit(uint256 expectedEpoch, bytes32 modelHash, bytes32 evidenceHash, string evidenceUri, (uint256 agentId, bytes32 serviceHash, uint8 verdict, uint16 checks)[] serviceResults)',
  'function submitSignedModelAudits((address auditor, uint256 epoch, bytes32 modelHash, bytes32 evidenceHash, string evidenceUri, (uint256 agentId, bytes32 serviceHash, uint8 verdict, uint16 checks)[] serviceResults, bytes signature)[] audits)',
  'function validityEpochs() view returns (uint8)',
  'event AuditCredited(uint256 indexed epoch, address indexed recipient, bytes32 indexed modelHash, uint256 requested, uint256 credited)',
  'event AuditorRegistrySet(address indexed auditorRegistry)',
  'event CreditsPerAuditSet(uint32 credits)',
  'event DiffReplacementReportsSet(uint8 reports)',
  'event EffectParamsSet(uint16 bonusBpsPerSame, uint16 maxBonusBps, uint16 penaltyBpsPerDiffSq)',
  'event MaxCreditsPerModelPerEpochSet(uint32 maxCredits)',
  'event ModelAudited(bytes32 indexed modelHash, address indexed auditor, uint256 indexed epoch, bytes32 evidenceHash, string evidenceUri, uint256 resultCount)',
  'event ModelCreditsPerAuditSet(bytes32 indexed modelHash, uint32 credits)',
  'event ModelServiceCleared(uint256 indexed agentId, bytes32 indexed serviceHash, uint256 epoch, uint256 roundNonce)',
  'event ModelServiceStatusChanged(uint256 indexed agentId, bytes32 indexed serviceHash, bytes32 modelHash, uint8 previous, uint8 current, uint16 diffChecks, uint256 epoch, uint64 validUntilEpoch)',
  'event ModelStatusChanged(uint256 indexed agentId, uint32 sameCount, uint32 diffCount)',
  'event RequiredReportsSet(uint8 indexed verdict, uint8 reports)',
  'event SelfAuditSkipped(uint256 indexed agentId, bytes32 indexed modelHash)',
  'event ServiceAudited(uint256 indexed agentId, bytes32 indexed serviceHash, address indexed auditor, address reporter, bytes32 modelHash, uint8 verdict, uint16 checks, uint256 round, uint256 reports, uint256 required)',
  'event UnknownAgentSkipped(uint256 indexed agentId, bytes32 indexed modelHash)',
  'event ValidityEpochsSet(uint8 validityEpochs)',
  'error EpochChanged()',
  'error GateMismatch()',
  'error InvalidAddress()',
  'error InvalidResults()',
  'error InvalidSignature()',
  'error InvalidUri()',
  'error InvalidValue()',
  'error NotAuditor()',
  'error OwnableUnauthorizedAccount(address account)',
  'error RewardsDisabled()',
  'error UnknownAgent()',
] as const;

/** `ModelCheckCodes`: the statistical model tests a DIFF names, by check bit. The contract takes no others. */
export const KBF_V2_CHECK = { QUESTIONS: 0, RANDOMNESS: 1 } as const;
export type KbfV2CheckBit = (typeof KBF_V2_CHECK)[keyof typeof KBF_V2_CHECK];
/** `AntseedKbfAuditsV2.CHECK_COUNT`. */
export const KBF_V2_CHECK_COUNT = 2;
/** A check bit as its flag in a result's `checks`. */
export function kbfV2CheckFlag(bit: KbfV2CheckBit): number { return 1 << bit; }

export interface KbfV2ServiceResult extends ServiceResultInput {
  /** For a DIFF, the flags of the checks that flagged it (at least one); 0 for any other verdict. */
  checks: number;
}

export interface KbfV2SubmitInput {
  expectedEpoch: bigint;
  modelHash: string;
  evidenceHash: string;
  evidenceUri: string;
  results: readonly KbfV2ServiceResult[];
}

/** A signed audit with the link to its evidence, which its sender adds. */
export interface SignedModelAuditSubmission extends SignedModelAudit {
  evidenceUri: string;
}

export interface AuditorRegistrySetEvent extends EventPosition {
  auditorRegistry: string;
}

/** `serviceStatus` of one seller service. */
export interface KbfV2ServiceStatus {
  modelHash: string;
  verdict: VerifierVerdict;
  epoch: bigint;
  validUntilEpoch: bigint;
  updatedAt: bigint;
  /** The checks that confirmed a DIFF; 0 for any other verdict. */
  diffChecks: number;
}

function positionOf(log: EventLog): EventPosition {
  return { blockNumber: log.blockNumber, logIndex: log.index, transactionHash: log.transactionHash };
}

export class KbfAuditsV2Client extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, KBF_AUDITS_V2_ABI);
  }

  async currentEpoch(): Promise<bigint> { return this.readOne<bigint>('currentEpoch'); }
  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  /** The auditor registry this module asks. */
  async auditorRegistry(): Promise<string> { return getAddress(await this.readOne<string>('auditorRegistry')); }
  async rewards(): Promise<string> { return getAddress(await this.readOne<string>('rewards')); }
  async sellerPools(): Promise<string> { return getAddress(await this.readOne<string>('sellerPools')); }
  async identityRegistry(): Promise<string> { return getAddress(await this.readOne<string>('identityRegistry')); }
  async requiredRole(): Promise<number> { return Number(await this.readOne('requiredRole')); }
  async requiredReports(verdict: VerifierVerdict): Promise<number> { return Number(await this.readOne('requiredReports', verdict)); }
  async diffReplacementReports(): Promise<number> { return Number(await this.readOne('diffReplacementReports')); }
  async validityEpochs(): Promise<number> { return Number(await this.readOne('validityEpochs')); }

  /** The service's current report round (reads the auditor registry's `revocationNonce` live). */
  async reportRound(agentId: number | bigint, serviceHash: string): Promise<bigint> {
    return this.readOne<bigint>('reportRound', big(agentId), serviceHash);
  }
  async reportKey(epoch: number | bigint, agentId: number | bigint, serviceHash: string, modelHash: string, round: number | bigint): Promise<string> {
    return this.readOne<string>('reportKey', big(epoch), big(agentId), serviceHash, modelHash, big(round));
  }
  /** The report under `key` of `reporter`: an auditor's payout address (`payoutOfAt`), not its key. */
  async reportOf(key: string, reporter: string): Promise<VerifierVerdict> { return Number(await this.readOne('reportOf', key, reporter)) as VerifierVerdict; }
  /** The checks the DIFF of `reporter` (an auditor's payout address) under `key` names; 0 for any other report. */
  async reportChecksOf(key: string, reporter: string): Promise<number> { return Number(await this.readOne('reportChecksOf', key, reporter)); }
  /** Distinct reporters of `verdict` under `key`. */
  async reportCount(key: string, verdict: VerifierVerdict): Promise<number> { return Number(await this.readOne('reportCount', key, verdict)); }
  /** Distinct reporters flagging check `bit` under `key`. */
  async checkReports(key: string, bit: KbfV2CheckBit): Promise<number> { return Number(await this.readOne('checkReports', key, bit)); }

  /** The last recorded verdict, live or expired. */
  async serviceStatus(agentId: number | bigint, serviceHash: string): Promise<KbfV2ServiceStatus> {
    const [status] = await this.read('serviceStatus', big(agentId), serviceHash);
    return {
      modelHash: String(status[0]),
      verdict: Number(status[1]) as VerifierVerdict,
      epoch: BigInt(status[2]),
      validUntilEpoch: BigInt(status[3]),
      updatedAt: BigInt(status[4]),
      diffChecks: Number(status[5]),
    };
  }
  async liveModelVerdict(agentId: number | bigint, serviceHash: string): Promise<VerifierVerdict> {
    return Number(await this.readOne('liveModelVerdict', big(agentId), serviceHash)) as VerifierVerdict;
  }
  /** How many of the agent's services have a live SAME and a live DIFF. */
  async modelStatus(agentId: number | bigint): Promise<{ sameCount: number; diffCount: number }> {
    const [same, diff] = await this.read('modelStatus', big(agentId));
    return { sameCount: Number(same), diffCount: Number(diff) };
  }
  async isModelVerified(agentId: number | bigint): Promise<boolean> { return Boolean(await this.readOne('isModelVerified', big(agentId))); }

  /** Credits an audit of `modelHash` earns. */
  async creditsFor(modelHash: string): Promise<bigint> { return this.readOne<bigint>('creditsFor', modelHash); }
  async maxCreditsPerModelPerEpoch(): Promise<number> { return Number(await this.readOne('maxCreditsPerModelPerEpoch')); }
  /** Audits of `modelHash` already credited in `epoch` to `reporter` (an auditor's payout address). */
  async creditedAudits(epoch: number | bigint, reporter: string, modelHash: string): Promise<bigint> {
    return this.readOne<bigint>('creditedAudits', big(epoch), reporter, modelHash);
  }

  /** The call arguments, results sorted as the contract requires. */
  submitArgs(input: KbfV2SubmitInput): unknown[] {
    return [
      input.expectedEpoch, input.modelHash, input.evidenceHash, input.evidenceUri,
      sortServiceResults(input.results).map((result) => [result.agentId, result.serviceHash, result.verdict, result.checks]),
    ];
  }
  /** `eth_call` of the submission as `from`: throws the revert a send would hit. */
  async simulateSubmit(from: string, input: KbfV2SubmitInput): Promise<void> {
    await this.simulate(from, 'submitModelAudit', ...this.submitArgs(input));
  }
  submitModelAudit(signer: AbstractSigner, input: KbfV2SubmitInput): Promise<VerificationWriteResult> {
    return this.write(signer, 'submitModelAudit', ...this.submitArgs(input));
  }
  /** The call argument of signed audits, each exactly as its auditor signed it. */
  signedSubmitArg(audits: readonly SignedModelAuditSubmission[]): unknown[] {
    return audits.map((audit) => [
      audit.auditor, audit.epoch, audit.modelHash, audit.evidenceHash, audit.evidenceUri,
      audit.serviceResults.map((result) => [result.agentId, result.serviceHash, result.verdict, result.checks]),
      audit.signature,
    ]);
  }
  /** `eth_call` of `submitSignedModelAudits` as `from`: throws the revert a send would hit. */
  async simulateSubmitSigned(from: string, audits: readonly SignedModelAuditSubmission[]): Promise<void> {
    await this.simulate(from, 'submitSignedModelAudits', this.signedSubmitArg(audits));
  }
  /**
   * Sends audits their auditors signed in one transaction, all or none. `signer` must be a KBF auditor itself.
   * `signedAuditBatches` splits more than one transaction can carry.
   */
  submitSignedModelAudits(signer: AbstractSigner, audits: readonly SignedModelAuditSubmission[]): Promise<VerificationWriteResult> {
    return this.write(signer, 'submitSignedModelAudits', this.signedSubmitArg(audits));
  }
  /** Owner only: moves the module to another auditor registry on the same emissions gate; open reports stop counting. */
  setAuditorRegistry(signer: AbstractSigner, newRegistry: string): Promise<VerificationWriteResult> {
    return this.write(signer, 'setAuditorRegistry', newRegistry);
  }

  async queryServiceAudits(
    filter: { agentId?: bigint; serviceHash?: string; auditor?: string } = {},
    fromBlock?: number,
    toBlock: number | 'latest' = 'latest',
  ): Promise<ServiceAuditedEvent[]> {
    const logs = await this.queryEvents('ServiceAudited', [filter.agentId ?? null, filter.serviceHash ?? null, filter.auditor ?? null], fromBlock, toBlock);
    return logs.map((log) => ({
      agentId: BigInt(log.args[0]),
      serviceHash: String(log.args[1]),
      auditor: getAddress(String(log.args[2])),
      reporter: getAddress(String(log.args[3])),
      modelHash: String(log.args[4]),
      verdict: Number(log.args[5]) as VerifierVerdict,
      checks: Number(log.args[6]),
      round: BigInt(log.args[7]),
      reports: Number(log.args[8]),
      required: Number(log.args[9]),
      ...positionOf(log),
    }));
  }

  async queryModelAudits(
    filter: { modelHash?: string; auditor?: string; epoch?: bigint } = {},
    fromBlock?: number,
    toBlock: number | 'latest' = 'latest',
  ): Promise<ModelAuditedEvent[]> {
    const logs = await this.queryEvents('ModelAudited', [filter.modelHash ?? null, filter.auditor ?? null, filter.epoch ?? null], fromBlock, toBlock);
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

  /** `AuditorRegistrySet` logs in block/log order; each swap bumps `_roundOffset` and resets open rounds. */
  async queryAuditorRegistrySet(
    fromBlock?: number,
    toBlock: number | 'latest' = 'latest',
  ): Promise<AuditorRegistrySetEvent[]> {
    const logs = await this.queryEvents('AuditorRegistrySet', [], fromBlock, toBlock);
    return logs.map((log) => ({
      auditorRegistry: getAddress(String(log.args[0])),
      ...positionOf(log),
    }));
  }
}
