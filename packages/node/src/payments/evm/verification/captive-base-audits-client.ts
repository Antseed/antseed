import { getAddress, type AbstractSigner, type Result } from 'ethers';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedCaptiveBaseAudits`: a permissionless state audit proving, from frozen per-epoch usage, that
 * a seller's epoch points came overwhelmingly from captive buyers. Anyone may submit; it earns no
 * credits. A witness lists the seller's captive buyers in strictly ascending address order, each with
 * the non-established other agents it spent at in the epoch (strictly ascending, at most
 * `MAX_BAD_AGENTS`). At most `MAX_CHUNK_BUYERS` buyers fit one `audit()`; more go through
 * `stageAudit` + `addWitnessChunk` + `finalizeAudit`, bound to the stager and to `paramsVersion`.
 */
export const CAPTIVE_BASE_AUDITS_ABI = [
  'function addWitnessChunk(bytes32 subId, address[] buyers, uint256[][] otherAgents)',
  'function clearedVersion(uint256 epoch, uint256 agentId) view returns (uint32 version)',
  'function audit(uint256 epoch, uint256 agentId, address[] buyers, uint256[][] badAgents) returns ((bool captiveHit, uint8 tier, bool beforeClaimable, uint16 sellerCapBps, uint16 captiveShareBps, uint32 paramsVersion, uint64 auditedEpoch, uint64 validUntilEpoch) record, bool recorded)',
  'function auditorRegistry() view returns (address)',
  'function currentEpoch() view returns (uint256)',
  'function disqualifiesStandingAt(uint256 agentId, uint256 epoch) view returns (bool)',
  'function emissionsGate() view returns (address)',
  'function epochEffect(uint256 agentId, uint256 epoch) view returns ((uint16 sellerCapBps, uint16 buyerCapBps, uint16 sellerBonusBps, uint16 buyerBonusBps, uint8 flags))',
  'function finalizeAudit(bytes32 subId) returns ((bool captiveHit, uint8 tier, bool beforeClaimable, uint16 sellerCapBps, uint16 captiveShareBps, uint32 paramsVersion, uint64 auditedEpoch, uint64 validUntilEpoch) record, bool recorded)',
  'function hitsInWindow(uint256 endEpoch, uint256 agentId, uint256 window) view returns (uint256 hits)',
  'function isEstablishedSeller(uint256 epoch, uint256 agentId) view returns (bool)',
  'function isInGoodStanding(uint256 epoch, uint256 agentId) view returns (bool)',
  'function latestPenalty(uint256 agentId) view returns ((bool captiveHit, uint8 tier, bool beforeClaimable, uint16 sellerCapBps, uint16 captiveShareBps, uint32 paramsVersion, uint64 auditedEpoch, uint64 validUntilEpoch))',
  'function liveEffect(uint256 agentId) view returns ((uint16 sellerCapBps, uint16 buyerCapBps, uint16 sellerBonusBps, uint16 buyerBonusBps, uint8 flags))',
  'function MAX_BAD_AGENTS() view returns (uint256)',
  'function MAX_CHUNK_BUYERS() view returns (uint256)',
  'function MAX_LOOKBACK_EPOCHS() view returns (uint8)',
  'function MAX_OTHER_AGENTS() view returns (uint256)',
  'function MAX_VALIDITY_EPOCHS() view returns (uint8)',
  'function MAX_WINDOW_EPOCHS() view returns (uint8)',
  'function minStandingStake() view returns (uint256)',
  'function params() view returns (uint8 windowEpochs, uint8 validityEpochs, uint8 severeValidityEpochs, uint8 tier1Hits, uint8 tier2Hits, uint8 tier3Hits, uint16 minExternalBps, uint16 minCaptiveShareBps, uint16 tier1CapBps, uint16 tier2CapBps, uint16 tier3CapBps, uint128 minEpochPoints, uint128 maxNonCaptivePoints)',
  'function paramsVersion() view returns (uint32)',
  'function recordAt(uint256 epoch, uint256 agentId) view returns ((bool captiveHit, uint8 tier, bool beforeClaimable, uint16 sellerCapBps, uint16 captiveShareBps, uint32 paramsVersion, uint64 auditedEpoch, uint64 validUntilEpoch))',
  'function recordCleared(uint256 epoch, uint256 agentId) view returns (bool cleared)',
  'function reevaluate(uint256 epoch, uint256 agentId) returns ((bool captiveHit, uint8 tier, bool beforeClaimable, uint16 sellerCapBps, uint16 captiveShareBps, uint32 paramsVersion, uint64 auditedEpoch, uint64 validUntilEpoch) record, bool recorded)',
  'function sellerPools() view returns (address)',
  'function stageAudit(uint256 epoch, uint256 agentId) returns (bytes32 subId)',
  'function standingLookbackEpochs() view returns (uint8)',
  'function standingMinActiveEpochs() view returns (uint8)',
  'function standingMinEpochPoints() view returns (uint256)',
  'function submission(bytes32 subId) view returns ((address stager, uint64 epoch, bool finalized, uint32 paramsVersion, uint32 buyerCount, address lastBuyer, uint256 agentId, uint256 agentEpochPoints, uint256 matchedEpochPoints, uint256 witnessedEpochPoints, address registryAtStage))',
  'function submissionNonce() view returns (uint256)',
  'function usageAccounting() view returns (address)',
  'function verificationRegistry() view returns (address)',
  'event CaptiveAuditFinalized(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, (bool captiveHit, uint8 tier, bool beforeClaimable, uint16 sellerCapBps, uint16 captiveShareBps, uint32 paramsVersion, uint64 auditedEpoch, uint64 validUntilEpoch) record, uint256 agentEpochPoints, uint256 captiveEpochPoints, uint256 witnessedEpochPoints, bool recorded)',
  'event ParamsSet((uint8 windowEpochs, uint8 validityEpochs, uint8 severeValidityEpochs, uint8 tier1Hits, uint8 tier2Hits, uint8 tier3Hits, uint16 minExternalBps, uint16 minCaptiveShareBps, uint16 tier1CapBps, uint16 tier2CapBps, uint16 tier3CapBps, uint128 minEpochPoints, uint128 maxNonCaptivePoints) params, uint32 paramsVersion)',
  'event RecordCleared(uint256 indexed epoch, uint256 indexed agentId, bool historyCleared)',
  'event StandingParamsSet(uint256 minStandingStake, uint8 lookbackEpochs, uint8 minActiveEpochs, uint256 minEpochPoints)',
  'event StateAuditStaged(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, address stager)',
  'event VerificationRegistrySet(address indexed verificationRegistry)',
  'event WitnessChunkAdded(bytes32 indexed subId, uint256 buyers, address lastBuyer)',
  'error AboveMaxNonCaptivePoints()',
  'error AlreadyFinalized()',
  'error BelowMinCaptiveShare()',
  'error BelowMinEpochPoints()',
  'error BuyerNotActive(address buyer)',
  'error BuyersNotAscending()',
  'error ConfigChanged()',
  'error EpochNotFinished()',
  'error EpochTooOld()',
  'error GateMismatch()',
  'error InvalidAddress()',
  'error InvalidValue()',
  'error LengthMismatch()',
  'error NotStager()',
  'error OtherAgentsNotAscending()',
  'error RecordWasCleared()',
  'error UnknownAgent()',
  'error UnknownSubmission()',
] as const;

/** `AntseedCaptiveBaseAudits.MAX_CHUNK_BUYERS` / `MAX_BAD_AGENTS`. */
export const CAPTIVE_MAX_CHUNK_BUYERS = 64;
export const CAPTIVE_MAX_BAD_AGENTS = 32;

export interface CaptiveParams {
  windowEpochs: number;
  validityEpochs: number;
  severeValidityEpochs: number;
  tier1Hits: number;
  tier2Hits: number;
  tier3Hits: number;
  minExternalBps: number;
  minCaptiveShareBps: number;
  tier1CapBps: number;
  tier2CapBps: number;
  tier3CapBps: number;
  minEpochPoints: bigint;
  maxNonCaptivePoints: bigint;
}

export interface CaptiveRecord {
  captiveHit: boolean;
  /** 0 warning only, 1..3 the tier. */
  tier: number;
  beforeClaimable: boolean;
  sellerCapBps: number;
  captiveShareBps: number;
  paramsVersion: number;
  auditedEpoch: bigint;
  validUntilEpoch: bigint;
}

export interface CaptiveSubmission {
  stager: string;
  epoch: bigint;
  finalized: boolean;
  paramsVersion: number;
  buyerCount: number;
  lastBuyer: string;
  agentId: bigint;
  agentEpochPoints: bigint;
  matchedEpochPoints: bigint;
  witnessedEpochPoints: bigint;
  registryAtStage: string;
}

function record(value: Result | unknown[]): CaptiveRecord {
  const r = value as unknown[];
  return {
    captiveHit: Boolean(r[0]),
    tier: Number(r[1]),
    beforeClaimable: Boolean(r[2]),
    sellerCapBps: Number(r[3]),
    captiveShareBps: Number(r[4]),
    paramsVersion: Number(r[5]),
    auditedEpoch: BigInt(r[6] as bigint),
    validUntilEpoch: BigInt(r[7] as bigint),
  };
}

export interface CaptiveFinalized {
  subId: string;
  epoch: bigint;
  agentId: bigint;
  record: CaptiveRecord;
  agentEpochPoints: bigint;
  captiveEpochPoints: bigint;
  witnessedEpochPoints: bigint;
  recorded: boolean;
}

/** The `CaptiveAuditFinalized` event of a write, when it has one. */
export function captiveFinalizedOf(result: VerificationWriteResult): CaptiveFinalized | null {
  const log = result.logs.find((entry) => entry.name === 'CaptiveAuditFinalized');
  if (!log) return null;
  return {
    subId: String(log.args[0]),
    epoch: BigInt(log.args[1]),
    agentId: BigInt(log.args[2]),
    record: record(log.args[3]),
    agentEpochPoints: BigInt(log.args[4]),
    captiveEpochPoints: BigInt(log.args[5]),
    witnessedEpochPoints: BigInt(log.args[6]),
    recorded: Boolean(log.args[7]),
  };
}

export class CaptiveBaseAuditsClient extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, CAPTIVE_BASE_AUDITS_ABI);
  }

  async currentEpoch(): Promise<bigint> { return this.readOne<bigint>('currentEpoch'); }
  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  async auditorRegistry(): Promise<string> { return getAddress(await this.readOne<string>('auditorRegistry')); }
  async verificationRegistry(): Promise<string> { return getAddress(await this.readOne<string>('verificationRegistry')); }
  async usageAccounting(): Promise<string> { return getAddress(await this.readOne<string>('usageAccounting')); }
  async sellerPools(): Promise<string> { return getAddress(await this.readOne<string>('sellerPools')); }
  async params(): Promise<CaptiveParams> {
    const p = await this.read('params');
    return {
      windowEpochs: Number(p[0]), validityEpochs: Number(p[1]), severeValidityEpochs: Number(p[2]),
      tier1Hits: Number(p[3]), tier2Hits: Number(p[4]), tier3Hits: Number(p[5]),
      minExternalBps: Number(p[6]), minCaptiveShareBps: Number(p[7]),
      tier1CapBps: Number(p[8]), tier2CapBps: Number(p[9]), tier3CapBps: Number(p[10]),
      minEpochPoints: BigInt(p[11]), maxNonCaptivePoints: BigInt(p[12]),
    };
  }
  async paramsVersion(): Promise<number> { return Number(await this.readOne('paramsVersion')); }
  async recordAt(epoch: number | bigint, agentId: number | bigint): Promise<CaptiveRecord> {
    return record((await this.read('recordAt', big(epoch), big(agentId)))[0]);
  }
  async latestPenalty(agentId: number | bigint): Promise<CaptiveRecord> {
    return record((await this.read('latestPenalty', big(agentId)))[0]);
  }
  async hitsInWindow(endEpoch: number | bigint, agentId: number | bigint, window: number): Promise<number> {
    return Number(await this.readOne('hitsInWindow', big(endEpoch), big(agentId), window));
  }
  async recordCleared(epoch: number | bigint, agentId: number | bigint): Promise<boolean> {
    return Boolean(await this.readOne('recordCleared', big(epoch), big(agentId)));
  }
  async clearedVersion(epoch: number | bigint, agentId: number | bigint): Promise<number> {
    return Number(await this.readOne('clearedVersion', big(epoch), big(agentId)));
  }
  async isEstablishedSeller(epoch: number | bigint, agentId: number | bigint): Promise<boolean> {
    return Boolean(await this.readOne('isEstablishedSeller', big(epoch), big(agentId)));
  }
  async isInGoodStanding(epoch: number | bigint, agentId: number | bigint): Promise<boolean> {
    return Boolean(await this.readOne('isInGoodStanding', big(epoch), big(agentId)));
  }
  async submission(subId: string): Promise<CaptiveSubmission> {
    const [s] = await this.read('submission', subId);
    return {
      stager: getAddress(String(s[0])), epoch: BigInt(s[1]), finalized: Boolean(s[2]), paramsVersion: Number(s[3]),
      buyerCount: Number(s[4]), lastBuyer: getAddress(String(s[5])), agentId: BigInt(s[6]),
      agentEpochPoints: BigInt(s[7]), matchedEpochPoints: BigInt(s[8]), witnessedEpochPoints: BigInt(s[9]),
      registryAtStage: getAddress(String(s[10])),
    };
  }

  /** `eth_call` of a one-transaction audit as `from`: the record it would store, or the revert. */
  async simulateAudit(from: string, epoch: bigint, agentId: bigint, buyers: readonly string[], badAgents: readonly (readonly bigint[])[]): Promise<{ record: CaptiveRecord; recorded: boolean }> {
    const result = await this.simulate(from, 'audit', epoch, agentId, buyers, badAgents);
    return { record: record(result[0]), recorded: Boolean(result[1]) };
  }
  audit(signer: AbstractSigner, epoch: bigint, agentId: bigint, buyers: readonly string[], badAgents: readonly (readonly bigint[])[]): Promise<VerificationWriteResult> {
    return this.write(signer, 'audit', epoch, agentId, buyers, badAgents);
  }
  /** Stages a chunked audit; the submission id comes from its `StateAuditStaged` log. */
  async stageAudit(signer: AbstractSigner, epoch: bigint, agentId: bigint): Promise<VerificationWriteResult & { subId: string }> {
    const result = await this.write(signer, 'stageAudit', epoch, agentId);
    const staged = result.logs.find((log) => log.name === 'StateAuditStaged');
    if (!staged) throw new Error(`stageAudit ${result.hash} emitted no StateAuditStaged`);
    return { ...result, subId: String(staged.args[0]) };
  }
  async simulateWitnessChunk(from: string, subId: string, buyers: readonly string[], badAgents: readonly (readonly bigint[])[]): Promise<void> {
    await this.simulate(from, 'addWitnessChunk', subId, buyers, badAgents);
  }
  addWitnessChunk(signer: AbstractSigner, subId: string, buyers: readonly string[], badAgents: readonly (readonly bigint[])[]): Promise<VerificationWriteResult> {
    return this.write(signer, 'addWitnessChunk', subId, buyers, badAgents);
  }
  async simulateFinalize(from: string, subId: string): Promise<{ record: CaptiveRecord; recorded: boolean }> {
    const result = await this.simulate(from, 'finalizeAudit', subId);
    return { record: record(result[0]), recorded: Boolean(result[1]) };
  }
  finalizeAudit(signer: AbstractSigner, subId: string): Promise<VerificationWriteResult> {
    return this.write(signer, 'finalizeAudit', subId);
  }
  async simulateReevaluate(from: string, epoch: bigint, agentId: bigint): Promise<{ record: CaptiveRecord; recorded: boolean }> {
    const result = await this.simulate(from, 'reevaluate', epoch, agentId);
    return { record: record(result[0]), recorded: Boolean(result[1]) };
  }
  reevaluate(signer: AbstractSigner, epoch: bigint, agentId: bigint): Promise<VerificationWriteResult> {
    return this.write(signer, 'reevaluate', epoch, agentId);
  }
}
