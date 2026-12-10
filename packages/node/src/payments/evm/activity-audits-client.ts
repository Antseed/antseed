import {
  AbiCoder,
  Contract,
  EventLog,
  Interface,
  getAddress,
  keccak256,
  toUtf8Bytes,
  type AbstractSigner,
  type InterfaceAbi,
} from 'ethers';
import { BaseEvmClient } from './base-evm-client.js';
import { queryInBlockChunks, resolveScanFromBlock } from './block-range.js';
import { VerificationResultsClient, type AuditRewardSettings, type AuditorCredits } from './verification-results-client.js';

// ABI strings are copied from the Solidity signatures in packages/contracts (`forge inspect <name> abi`).

const MODULE_CONFIG_TUPLE =
  '(uint8 kind, bool enabled, uint8 validityEpochs, uint8 maxTier, uint32 configVersion, uint16 goodBpsPerTier, uint16 badPenaltyBps, bool zeroesSellerOnBad, bool zeroesCaptiveBuyerOnBad, uint8 escalateTier, bool disqualifiesStanding, uint128 minEpochPoints, bytes32 ruleHash, address submitter)';
const STORED_VERDICT_TUPLE =
  '(uint8 verdict, uint8 tier, uint32 configVersion, uint64 auditedEpoch, uint64 validUntilEpoch)';

/** `AntseedActivityStore`: activity verdicts per seller (agent), epoch start blocks and the claim gate. */
export const ACTIVITY_STORE_ABI = [
  'function currentEpoch() view returns (uint256)',
  'function genesis() view returns (uint256)',
  'function epochDuration() view returns (uint256)',
  'function epochStartTime(uint256 epoch) view returns (uint256)',
  'function epochStartBlock(uint256 epoch) view returns (uint64)',
  'function epochStartBlockHash(uint256 epoch) view returns (bytes32)',
  'function epochPeriod(uint256 epoch) view returns (uint64 startBlock, uint64 endBlock)',
  'function recordEpochStartBlock(uint256 epoch, bytes firstHeader, bytes previousHeader)',
  `function moduleConfig(uint8 moduleIdx) view returns (${MODULE_CONFIG_TUPLE})`,
  `function verdictAt(uint256 epoch, uint256 agentId, uint8 moduleIdx) view returns (${STORED_VERDICT_TUPLE})`,
  `function latestVerdict(uint256 agentId, uint8 moduleIdx) view returns (${STORED_VERDICT_TUPLE})`,
  'function evidenceHashAt(uint256 epoch, uint256 agentId, uint8 moduleIdx) view returns (bytes32)',
  'function agentModuleMask(uint256 agentId) view returns (uint16)',
  'function activityMultiplierBps(uint256 agentId, bool buyerHasExternalSpend) view returns (uint16 sellerBps, uint16 buyerBps)',
  'function isInGoodStanding(uint256 epoch, uint256 agentId) view returns (bool)',
  'function isOnProbation(uint256 epoch, uint256 agentId) view returns (bool)',
  'function probationOf(uint256 agentId) view returns (uint64 fromEpoch, uint64 untilEpoch)',
  'function badEpochCountInWindow(uint256 endEpoch, uint256 agentId, uint8 moduleIdx, uint8 window) view returns (uint8)',
  'function claimableAt(uint256 epoch) view returns (bool)',
  'function agentClaimBps(uint256 agentId, uint256 epoch) view returns (uint16)',
  'function penalizedAgents(uint256 epoch) view returns (uint256[])',
  'function MAX_MODULES() view returns (uint8)',
  'event VerdictRecorded(uint256 indexed epoch, uint256 indexed agentId, uint8 indexed moduleIdx, uint8 verdict, uint8 tier, uint32 configVersion, uint64 validUntilEpoch, bytes32 evidenceHash)',
  'event VerdictCleared(uint256 indexed epoch, uint256 indexed agentId, uint8 indexed moduleIdx)',
  'event EpochStartBlockRecorded(uint256 indexed epoch, uint64 blockNumber, bytes32 blockHash, address recorder)',
] as const;

const SUBMISSION_TUPLE =
  '(address stager, uint64 epoch, uint8 moduleIdx, uint8 rule, bool finalized, bool operatorMode, uint32 configVersion, uint32 paramsVersion, uint32 buyerCount, address lastBuyer, uint256 agentId, uint256 agentEpochPoints, uint256 matchedEpochPoints, uint256 freshEpochPoints, uint256 witnessedEpochPoints)';

/** `AntseedActivityStateAudits`: state audits staged, witnessed in buyer chunks and finalized on chain. */
export const ACTIVITY_STATE_AUDITS_ABI = [
  'function stageStateAudit(uint256 epoch, uint256 agentId, uint8 moduleIdx) returns (bytes32 subId)',
  'function addCaptiveWitnessChunk(bytes32 subId, address[] buyers, uint256[][] otherGoodAgents)',
  'function addEstablishedWitnessChunk(bytes32 subId, address[] buyers, uint256[][] otherGoodAgents)',
  'function finalizeStateAudit(bytes32 subId) returns (uint8 verdict, uint8 tier)',
  `function submission(bytes32 subId) view returns (${SUBMISSION_TUPLE})`,
  'function moduleRule(uint8 moduleIdx) view returns (uint8 rule)',
  'function witnessOperators(address operator) view returns (bool approved)',
  'function paramsVersion() view returns (uint32)',
  'function captiveParams() view returns (uint8 minOtherGoodSellers, uint16 minExternalWeightedBps, uint16 minSecondSellerBps, uint16 captiveThresholdBps, uint16 immediateCaptiveBps, uint16 freshEscalationBps, uint8 window, uint8 windowCount, uint32 freshWindowSec, uint128 maxNonCaptivePoints, uint128 freshMaxNonCaptivePoints)',
  'function establishedParams() view returns (uint8 minOtherGoodSellers, uint16 minExternalWeightedBps, uint16 minSecondSellerBps, uint32 minBuyerAgeSec, uint16 tier1Bps, uint16 tier2Bps, uint16 tier3Bps)',
  'event StateAuditStaged(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, uint8 moduleIdx, address stager)',
  'event WitnessChunkAdded(bytes32 indexed subId, uint256 buyers, address lastBuyer)',
  'event StateAuditFinalized(bytes32 indexed subId, uint256 indexed epoch, uint256 indexed agentId, uint8 moduleIdx, uint8 verdict, uint8 tier, uint256 shareBps, uint256 agentEpochPoints, uint256 matchedEpochPoints, uint256 witnessedEpochPoints, bool recorded)',
] as const;

/** `AntseedActivityQuorumAudits`: assigned auditors observe a seller; credits go to the results layer. */
export const ACTIVITY_QUORUM_AUDITS_ABI = [
  'function submitObservation(uint256 epoch, uint256 agentId, uint8 moduleIdx, uint8 verdict, bytes32 serviceId, bytes32 evidenceHash, string evidenceUri, bytes probeProof)',
  'function assignedAuditors(uint256 epoch, uint256 agentId, uint8 moduleIdx) view returns (address[] assigned)',
  'function standbyAuditors(uint256 epoch, uint256 agentId, uint8 moduleIdx) view returns (address[] standby)',
  'function activeStandbyCount(uint256 epoch) view returns (uint256)',
  'function canReport(uint256 epoch, uint256 agentId, uint8 moduleIdx, address auditor) view returns (bool)',
  'function isApprovedAt(address auditor, uint256 epoch) view returns (bool)',
  'function auditorSetAt(uint256 epoch) view returns (address[] set)',
  'function auditorCount() view returns (uint256)',
  'function probeMessageHash(uint256 epoch, address auditor, uint256 agentId, bytes32 channelId) view returns (bytes32)',
  'function observationKey(uint256 epoch, uint256 agentId, uint8 moduleIdx) view returns (bytes32)',
  'function observations(bytes32 key, address auditor) view returns (uint8 verdict)',
  'function badReports(uint256 epoch, uint256 agentId, uint8 moduleIdx) view returns (uint256)',
  'function goodReports(bytes32 key) view returns (uint256 reports)',
  'function badConfirmed(bytes32 key) view returns (bool confirmed)',
  'function goodRecorded(bytes32 key) view returns (bool recorded)',
  'function usedProbeChannel(bytes32 channelId) view returns (bool used)',
  'function minProbeSpend() view returns (uint128)',
  'function quorumSize() view returns (uint8)',
  'function requiredBadReports() view returns (uint8)',
  'function requiredGoodReports() view returns (uint8)',
  'function creditsPerObservation() view returns (uint32)',
  'function confirmedBadBonusCredits() view returns (uint32)',
  'function results() view returns (address)',
  'function MAX_EVIDENCE_URI_BYTES() view returns (uint256)',
  'event ObservationSubmitted(uint256 indexed epoch, uint256 indexed agentId, address indexed auditor, uint8 moduleIdx, uint8 verdict, bytes32 serviceId, bytes32 evidenceHash, string evidenceUri)',
  'event BadQuorumReached(uint256 indexed epoch, uint256 indexed agentId, uint8 indexed moduleIdx, bool recorded)',
  'event GoodRecorded(uint256 indexed epoch, uint256 indexed agentId, uint8 indexed moduleIdx, bool recorded)',
  'event ProbeVerified(uint256 indexed epoch, uint256 indexed agentId, address indexed auditor, bytes32 channelId)',
] as const;

/** Mirrors `IAntseedActivityStore.VerdictKind`. */
export const ACTIVITY_VERDICT = { NONE: 0, GOOD: 1, BAD: 2, EVIDENCE: 3 } as const;
export type ActivityVerdict = (typeof ACTIVITY_VERDICT)[keyof typeof ACTIVITY_VERDICT];
export type ActivityVerdictName = keyof typeof ACTIVITY_VERDICT;

/** Mirrors `IAntseedActivityStore.AuditKind`. */
export const ACTIVITY_AUDIT_KIND = { STATE: 0, QUORUM: 1, PROOF: 2 } as const;

/** Mirrors `AntseedActivityStateAudits.StateRule`. */
export const ACTIVITY_STATE_RULE = { NONE: 0, CAPTIVE_BASE: 1, ESTABLISHED_BUYERS: 2 } as const;
export type ActivityStateRule = (typeof ACTIVITY_STATE_RULE)[keyof typeof ACTIVITY_STATE_RULE];

/** `AntseedChannels.ChannelStatus.Settled`: the only status a GOOD probe channel may have. */
export const PROBE_CHANNEL_SETTLED_STATUS = 2;

/** `PROBE_TAG` of `AntseedActivityQuorumAudits`. */
export const ACTIVITY_PROBE_TAG = keccak256(toUtf8Bytes('AntseedActivityProbe(v1)'));

/** Longest evidence link the quorum contract takes. */
/** `AntseedActivityStore.MAX_MODULES`: module slots are 0 to 15. */
export const ACTIVITY_MAX_MODULES = 16;
export const MAX_ACTIVITY_EVIDENCE_URI_BYTES = 200;

export function activityVerdictName(value: number): ActivityVerdictName {
  const entry = Object.entries(ACTIVITY_VERDICT).find(([, v]) => v === value);
  if (!entry) throw new Error(`Unknown activity verdict ${value}`);
  return entry[0] as ActivityVerdictName;
}

/**
 * The message a probe channel's buyer signs (EIP-191 personal_sign) so an auditor can report GOOD,
 * exactly as `probeMessageHash` computes it on chain.
 */
export function activityProbeMessageHash(input: {
  chainId: number | bigint;
  quorumAddress: string;
  epoch: number | bigint;
  auditor: string;
  agentId: number | bigint;
  channelId: string;
}): string {
  return keccak256(AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'uint256', 'address', 'uint256', 'address', 'uint256', 'bytes32'],
    [
      ACTIVITY_PROBE_TAG,
      BigInt(input.chainId),
      getAddress(input.quorumAddress),
      BigInt(input.epoch),
      getAddress(input.auditor),
      BigInt(input.agentId),
      input.channelId,
    ],
  ));
}

/** `probeProof` of a GOOD observation: `abi.encode(bytes32 channelId, bytes buyerSig)`. */
export function encodeProbeProof(channelId: string, buyerSignature: string): string {
  return AbiCoder.defaultAbiCoder().encode(['bytes32', 'bytes'], [channelId, buyerSignature]);
}

export function decodeProbeProof(proof: string): { channelId: string; buyerSignature: string } {
  const [channelId, buyerSignature] = AbiCoder.defaultAbiCoder().decode(['bytes32', 'bytes'], proof);
  return { channelId: String(channelId), buyerSignature: String(buyerSignature) };
}

/**
 * Checks an evidence link the way the quorum contract does: empty, or `ipfs://` / `https://` of at
 * most 200 bytes with no spaces, control characters, quotes, angle brackets, backslashes or backticks.
 */
export function isValidActivityEvidenceUri(uri: string): boolean {
  const bytes = toUtf8Bytes(uri);
  if (bytes.length === 0) return true;
  if (bytes.length > MAX_ACTIVITY_EVIDENCE_URI_BYTES) return false;
  if (!(uri.startsWith('https://') && bytes.length > 8) && !(uri.startsWith('ipfs://') && bytes.length > 7)) return false;
  for (const byte of bytes) {
    if (byte <= 0x20 || byte === 0x7f || byte === 0x22 || byte === 0x27 || byte === 0x3c || byte === 0x3e || byte === 0x5c || byte === 0x60) {
      return false;
    }
  }
  return true;
}

export interface ActivityModuleConfig {
  kind: number;
  enabled: boolean;
  validityEpochs: number;
  maxTier: number;
  configVersion: number;
  goodBpsPerTier: number;
  badPenaltyBps: number;
  zeroesSellerOnBad: boolean;
  zeroesCaptiveBuyerOnBad: boolean;
  escalateTier: number;
  disqualifiesStanding: boolean;
  minEpochPoints: bigint;
  ruleHash: string;
  submitter: string;
}

export interface ActivityStoredVerdict {
  verdict: ActivityVerdict;
  tier: number;
  configVersion: number;
  auditedEpoch: bigint;
  validUntilEpoch: bigint;
}

export interface StateAuditSubmission {
  stager: string;
  epoch: bigint;
  moduleIdx: number;
  rule: ActivityStateRule;
  finalized: boolean;
  operatorMode: boolean;
  configVersion: number;
  paramsVersion: number;
  buyerCount: number;
  lastBuyer: string;
  agentId: bigint;
  agentEpochPoints: bigint;
  matchedEpochPoints: bigint;
  freshEpochPoints: bigint;
  witnessedEpochPoints: bigint;
}

export interface CaptiveParams {
  minOtherGoodSellers: number;
  minExternalWeightedBps: number;
  minSecondSellerBps: number;
  captiveThresholdBps: number;
  immediateCaptiveBps: number;
  freshEscalationBps: number;
  window: number;
  windowCount: number;
  freshWindowSec: number;
  maxNonCaptivePoints: bigint;
  freshMaxNonCaptivePoints: bigint;
}

export interface EstablishedParams {
  minOtherGoodSellers: number;
  minExternalWeightedBps: number;
  minSecondSellerBps: number;
  minBuyerAgeSec: number;
  tier1Bps: number;
  tier2Bps: number;
  tier3Bps: number;
}

export interface QuorumParams {
  quorumSize: number;
  requiredBadReports: number;
  requiredGoodReports: number;
  minProbeSpend: bigint;
  creditsPerObservation: number;
  confirmedBadBonusCredits: number;
}

export interface QuorumProgress {
  key: string;
  badReports: bigint;
  goodReports: bigint;
  badConfirmed: boolean;
  goodRecorded: boolean;
}

export interface SubmitObservationInput {
  epoch: number | bigint;
  agentId: number | bigint;
  moduleIdx: number;
  verdict: ActivityVerdict;
  /** `keccak256` of the trimmed service id, as SpendingAuth metadata carries it. */
  serviceId: string;
  /** Required for BAD: hash of the pinned evidence. */
  evidenceHash?: string;
  /** Required for BAD: `ipfs://` or `https://` link of the pinned evidence. */
  evidenceUri?: string;
  /** Required for GOOD: `encodeProbeProof(channelId, buyerSignature)`. */
  probeProof?: string;
}

export interface ActivityVerdictRecordedEvent {
  epoch: bigint;
  agentId: bigint;
  moduleIdx: number;
  verdict: ActivityVerdict;
  tier: number;
  configVersion: number;
  validUntilEpoch: bigint;
  evidenceHash: string;
  blockNumber: number;
  transactionHash: string;
}

export interface ActivityObservationEvent {
  epoch: bigint;
  agentId: bigint;
  auditor: string;
  moduleIdx: number;
  verdict: ActivityVerdict;
  serviceId: string;
  evidenceHash: string;
  evidenceUri: string;
  blockNumber: number;
  transactionHash: string;
}

export interface ActivityAuditsClientConfig {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  evmChainId?: number;
  /** `AntseedActivityStore`. */
  storeAddress: string;
  /** `AntseedActivityStateAudits`; state-audit methods throw without it. */
  stateAuditsAddress?: string;
  /** `AntseedActivityQuorumAudits`; quorum methods throw without it. */
  quorumAuditsAddress?: string;
  /** `AntseedVerificationResults`; read from `quorum.results()` when absent. */
  resultsAddress?: string;
  /** Floor for event scans; without it, scans need an explicit `fromBlock`. */
  deploymentBlock?: number;
  logQueryChunkBlocks?: number;
  receiptWaitLimitMs?: number;
}

const NO_READ_CACHE = { cacheTimeout: -1 } as const;

function word(result: unknown, name: string, index: number): unknown {
  const record = result as Record<string, unknown> & unknown[];
  return record[name] ?? record[index];
}

function toModuleConfig(raw: unknown): ActivityModuleConfig {
  return {
    kind: Number(word(raw, 'kind', 0)),
    enabled: Boolean(word(raw, 'enabled', 1)),
    validityEpochs: Number(word(raw, 'validityEpochs', 2)),
    maxTier: Number(word(raw, 'maxTier', 3)),
    configVersion: Number(word(raw, 'configVersion', 4)),
    goodBpsPerTier: Number(word(raw, 'goodBpsPerTier', 5)),
    badPenaltyBps: Number(word(raw, 'badPenaltyBps', 6)),
    zeroesSellerOnBad: Boolean(word(raw, 'zeroesSellerOnBad', 7)),
    zeroesCaptiveBuyerOnBad: Boolean(word(raw, 'zeroesCaptiveBuyerOnBad', 8)),
    escalateTier: Number(word(raw, 'escalateTier', 9)),
    disqualifiesStanding: Boolean(word(raw, 'disqualifiesStanding', 10)),
    minEpochPoints: BigInt(word(raw, 'minEpochPoints', 11) as bigint),
    ruleHash: String(word(raw, 'ruleHash', 12)),
    submitter: getAddress(String(word(raw, 'submitter', 13))),
  };
}

function toStoredVerdict(raw: unknown): ActivityStoredVerdict {
  return {
    verdict: Number(word(raw, 'verdict', 0)) as ActivityVerdict,
    tier: Number(word(raw, 'tier', 1)),
    configVersion: Number(word(raw, 'configVersion', 2)),
    auditedEpoch: BigInt(word(raw, 'auditedEpoch', 3) as bigint),
    validUntilEpoch: BigInt(word(raw, 'validUntilEpoch', 4) as bigint),
  };
}

function toSubmission(raw: unknown): StateAuditSubmission {
  return {
    stager: getAddress(String(word(raw, 'stager', 0))),
    epoch: BigInt(word(raw, 'epoch', 1) as bigint),
    moduleIdx: Number(word(raw, 'moduleIdx', 2)),
    rule: Number(word(raw, 'rule', 3)) as ActivityStateRule,
    finalized: Boolean(word(raw, 'finalized', 4)),
    operatorMode: Boolean(word(raw, 'operatorMode', 5)),
    configVersion: Number(word(raw, 'configVersion', 6)),
    paramsVersion: Number(word(raw, 'paramsVersion', 7)),
    buyerCount: Number(word(raw, 'buyerCount', 8)),
    lastBuyer: getAddress(String(word(raw, 'lastBuyer', 9))),
    agentId: BigInt(word(raw, 'agentId', 10) as bigint),
    agentEpochPoints: BigInt(word(raw, 'agentEpochPoints', 11) as bigint),
    matchedEpochPoints: BigInt(word(raw, 'matchedEpochPoints', 12) as bigint),
    freshEpochPoints: BigInt(word(raw, 'freshEpochPoints', 13) as bigint),
    witnessedEpochPoints: BigInt(word(raw, 'witnessedEpochPoints', 14) as bigint),
  };
}

/** Sends writes to one of the activity contracts on the client's provider and nonce scope. */
class ActivityWriter extends BaseEvmClient {
  write(signer: AbstractSigner, abi: InterfaceAbi, method: string, ...args: unknown[]): Promise<string> {
    return this._execWrite(signer, abi, method, ...args);
  }
}

/**
 * Seller activity audits: the store, state audits and quorum audits, plus the results layer that pays
 * quorum auditors. Reads of the store go through this client's own contract address.
 */
export class ActivityAuditsClient extends BaseEvmClient {
  private readonly _config: ActivityAuditsClientConfig;
  private _resultsAddress: Promise<string> | null = null;

  constructor(config: ActivityAuditsClientConfig) {
    super(config.rpcUrl, config.storeAddress, config.fallbackRpcUrls, config.evmChainId, {
      ...NO_READ_CACHE,
      ...(config.receiptWaitLimitMs === undefined ? {} : { receiptWaitLimitMs: config.receiptWaitLimitMs }),
    });
    this._config = config;
  }

  get storeAddress(): string {
    return getAddress(this._contractAddress);
  }

  get stateAuditsAddress(): string {
    if (!this._config.stateAuditsAddress) throw new Error('No activity state audits contract configured (activityStateAuditsAddress).');
    return getAddress(this._config.stateAuditsAddress);
  }

  get quorumAuditsAddress(): string {
    if (!this._config.quorumAuditsAddress) throw new Error('No activity quorum audits contract configured (activityQuorumAuditsAddress).');
    return getAddress(this._config.quorumAuditsAddress);
  }

  private _store(): Contract {
    return new Contract(this._contractAddress, ACTIVITY_STORE_ABI, this._provider);
  }

  private _state(): Contract {
    return new Contract(this.stateAuditsAddress, ACTIVITY_STATE_AUDITS_ABI, this._provider);
  }

  private _quorum(): Contract {
    return new Contract(this.quorumAuditsAddress, ACTIVITY_QUORUM_AUDITS_ABI, this._provider);
  }

  private _writer(address: string): ActivityWriter {
    return new ActivityWriter(this._config.rpcUrl, address, this._config.fallbackRpcUrls, this._config.evmChainId, {
      ...NO_READ_CACHE,
      ...(this._config.receiptWaitLimitMs === undefined ? {} : { receiptWaitLimitMs: this._config.receiptWaitLimitMs }),
    }).withProvider(this._provider);
  }

  // ── store ──────────────────────────────────────────────────────────

  /** The current epoch exactly as the store (and so every audit contract) checks it. */
  async currentEpochWindow(): Promise<{ epoch: bigint; startedAt: number; endsAt: number }> {
    const store = this._store();
    const [epoch, genesis, duration] = await Promise.all([
      store.getFunction('currentEpoch')(),
      store.getFunction('genesis')(),
      store.getFunction('epochDuration')(),
    ]);
    const startedAt = Number(BigInt(genesis) + BigInt(epoch) * BigInt(duration));
    return { epoch: BigInt(epoch), startedAt, endsAt: startedAt + Number(duration) };
  }

  async epochStartTime(epoch: number | bigint): Promise<number> {
    return Number(await this._store().getFunction('epochStartTime')(BigInt(epoch)));
  }

  /** The recorded first block of `epoch` (0 and the zero hash while unrecorded). */
  async epochStartBlock(epoch: number | bigint): Promise<{ blockNumber: number; blockHash: string }> {
    const store = this._store();
    const [blockNumber, blockHash] = await Promise.all([
      store.getFunction('epochStartBlock')(BigInt(epoch)),
      store.getFunction('epochStartBlockHash')(BigInt(epoch)),
    ]);
    return { blockNumber: Number(blockNumber), blockHash: String(blockHash) };
  }

  /** Blocks of `epoch`; `endBlock` is 0 until the next epoch's start is recorded. */
  async epochPeriod(epoch: number | bigint): Promise<{ startBlock: number; endBlock: number }> {
    const [startBlock, endBlock] = await this._store().getFunction('epochPeriod')(BigInt(epoch));
    return { startBlock: Number(startBlock), endBlock: Number(endBlock) };
  }

  /** Proves and records `epoch`'s first block from its RLP header and its parent's (permissionless). */
  recordEpochStartBlock(signer: AbstractSigner, epoch: number | bigint, firstHeader: string, previousHeader: string): Promise<string> {
    return this._writer(this._contractAddress)
      .write(signer, ACTIVITY_STORE_ABI, 'recordEpochStartBlock', BigInt(epoch), firstHeader, previousHeader);
  }

  async moduleConfig(moduleIdx: number): Promise<ActivityModuleConfig> {
    return toModuleConfig(await this._store().getFunction('moduleConfig')(moduleIdx));
  }

  /** Every configured module slot (submitter set), with its index. */
  async moduleConfigs(): Promise<Array<ActivityModuleConfig & { moduleIdx: number }>> {
    const max = Number(await this._store().getFunction('MAX_MODULES')());
    const configs = await Promise.all(Array.from({ length: max }, (_, i) => this.moduleConfig(i)));
    return configs.flatMap((config, moduleIdx) =>
      config.submitter === getAddress('0x' + '00'.repeat(20)) ? [] : [{ ...config, moduleIdx }]);
  }

  async verdictAt(epoch: number | bigint, agentId: number | bigint, moduleIdx: number): Promise<ActivityStoredVerdict> {
    return toStoredVerdict(await this._store().getFunction('verdictAt')(BigInt(epoch), BigInt(agentId), moduleIdx));
  }

  async latestVerdict(agentId: number | bigint, moduleIdx: number): Promise<ActivityStoredVerdict> {
    return toStoredVerdict(await this._store().getFunction('latestVerdict')(BigInt(agentId), moduleIdx));
  }

  async agentModuleMask(agentId: number | bigint): Promise<number> {
    return Number(await this._store().getFunction('agentModuleMask')(BigInt(agentId)));
  }

  async activityMultiplierBps(agentId: number | bigint, buyerHasExternalSpend: boolean): Promise<{ sellerBps: number; buyerBps: number }> {
    const [sellerBps, buyerBps] = await this._store().getFunction('activityMultiplierBps')(BigInt(agentId), buyerHasExternalSpend);
    return { sellerBps: Number(sellerBps), buyerBps: Number(buyerBps) };
  }

  async isInGoodStanding(epoch: number | bigint, agentId: number | bigint): Promise<boolean> {
    return Boolean(await this._store().getFunction('isInGoodStanding')(BigInt(epoch), BigInt(agentId)));
  }

  async isOnProbation(epoch: number | bigint, agentId: number | bigint): Promise<boolean> {
    return Boolean(await this._store().getFunction('isOnProbation')(BigInt(epoch), BigInt(agentId)));
  }

  async probationOf(agentId: number | bigint): Promise<{ fromEpoch: bigint; untilEpoch: bigint }> {
    const [fromEpoch, untilEpoch] = await this._store().getFunction('probationOf')(BigInt(agentId));
    return { fromEpoch: BigInt(fromEpoch), untilEpoch: BigInt(untilEpoch) };
  }

  async agentClaimBps(agentId: number | bigint, epoch: number | bigint): Promise<number> {
    return Number(await this._store().getFunction('agentClaimBps')(BigInt(agentId), BigInt(epoch)));
  }

  async claimableAt(epoch: number | bigint): Promise<boolean> {
    return Boolean(await this._store().getFunction('claimableAt')(BigInt(epoch)));
  }

  async penalizedAgents(epoch: number | bigint): Promise<bigint[]> {
    const agents = await this._store().getFunction('penalizedAgents')(BigInt(epoch)) as bigint[];
    return [...agents].map((agent) => BigInt(agent));
  }

  /** `VerdictRecorded` logs, optionally for one epoch and agent. */
  async queryVerdicts(
    filter: { epoch?: number | bigint; agentId?: number | bigint } = {},
    fromBlock?: number,
    toBlock: number | 'latest' = 'latest',
  ): Promise<ActivityVerdictRecordedEvent[]> {
    const store = this._store();
    const event = store.filters.VerdictRecorded!(
      filter.epoch === undefined ? null : BigInt(filter.epoch),
      filter.agentId === undefined ? null : BigInt(filter.agentId),
    );
    const logs = await this._scan(store, event, fromBlock, toBlock);
    return logs.flatMap((log) => {
      if (!(log instanceof EventLog)) return [];
      const a = log.args;
      return [{
        epoch: BigInt(a[0]), agentId: BigInt(a[1]), moduleIdx: Number(a[2]), verdict: Number(a[3]) as ActivityVerdict,
        tier: Number(a[4]), configVersion: Number(a[5]), validUntilEpoch: BigInt(a[6]), evidenceHash: String(a[7]),
        blockNumber: log.blockNumber, transactionHash: log.transactionHash,
      }];
    });
  }

  // ── state audits ───────────────────────────────────────────────────

  async moduleRule(moduleIdx: number): Promise<ActivityStateRule> {
    return Number(await this._state().getFunction('moduleRule')(moduleIdx)) as ActivityStateRule;
  }

  async isWitnessOperator(operator: string): Promise<boolean> {
    return Boolean(await this._state().getFunction('witnessOperators')(getAddress(operator)));
  }

  async stateParamsVersion(): Promise<number> {
    return Number(await this._state().getFunction('paramsVersion')());
  }

  async captiveParams(): Promise<CaptiveParams> {
    const r = await this._state().getFunction('captiveParams')();
    return {
      minOtherGoodSellers: Number(r[0]), minExternalWeightedBps: Number(r[1]), minSecondSellerBps: Number(r[2]),
      captiveThresholdBps: Number(r[3]), immediateCaptiveBps: Number(r[4]), freshEscalationBps: Number(r[5]),
      window: Number(r[6]), windowCount: Number(r[7]), freshWindowSec: Number(r[8]),
      maxNonCaptivePoints: BigInt(r[9]), freshMaxNonCaptivePoints: BigInt(r[10]),
    };
  }

  async establishedParams(): Promise<EstablishedParams> {
    const r = await this._state().getFunction('establishedParams')();
    return {
      minOtherGoodSellers: Number(r[0]), minExternalWeightedBps: Number(r[1]), minSecondSellerBps: Number(r[2]),
      minBuyerAgeSec: Number(r[3]), tier1Bps: Number(r[4]), tier2Bps: Number(r[5]), tier3Bps: Number(r[6]),
    };
  }

  async submission(subId: string): Promise<StateAuditSubmission> {
    return toSubmission(await this._state().getFunction('submission')(subId));
  }

  /**
   * Stages a state audit and returns its submission id, read from the `StateAuditStaged` log of the
   * mined transaction.
   */
  async stageStateAudit(
    signer: AbstractSigner,
    epoch: number | bigint,
    agentId: number | bigint,
    moduleIdx: number,
  ): Promise<{ txHash: string; subId: string }> {
    const target = this.stateAuditsAddress;
    const txHash = await this._writer(target)
      .write(signer, ACTIVITY_STATE_AUDITS_ABI, 'stageStateAudit', BigInt(epoch), BigInt(agentId), moduleIdx);
    const receipt = await this._provider.getTransactionReceipt(txHash);
    const subId = receipt ? stagedSubmissionId(receipt.logs, target) : null;
    if (!subId) throw new Error(`No StateAuditStaged log in ${txHash}`);
    return { txHash, subId };
  }

  /** Simulates a witness chunk as `from` (an `eth_call`), so a chunk that would revert is never sent. */
  async simulateWitnessChunk(
    from: string,
    rule: ActivityStateRule,
    subId: string,
    buyers: readonly string[],
    otherGoodAgents: readonly (readonly bigint[])[],
  ): Promise<void> {
    await this._state().getFunction(witnessMethod(rule)).staticCall(subId, buyers, otherGoodAgents, { from: getAddress(from) });
  }

  addWitnessChunk(
    signer: AbstractSigner,
    rule: ActivityStateRule,
    subId: string,
    buyers: readonly string[],
    otherGoodAgents: readonly (readonly bigint[])[],
  ): Promise<string> {
    return this._writer(this.stateAuditsAddress)
      .write(signer, ACTIVITY_STATE_AUDITS_ABI, witnessMethod(rule), subId, buyers, otherGoodAgents);
  }

  /** The verdict `finalizeStateAudit` would give now, as `from` (an `eth_call`). */
  async simulateFinalize(from: string, subId: string): Promise<{ verdict: ActivityVerdict; tier: number }> {
    const [verdict, tier] = await this._state().getFunction('finalizeStateAudit').staticCall(subId, { from: getAddress(from) });
    return { verdict: Number(verdict) as ActivityVerdict, tier: Number(tier) };
  }

  finalizeStateAudit(signer: AbstractSigner, subId: string): Promise<string> {
    return this._writer(this.stateAuditsAddress).write(signer, ACTIVITY_STATE_AUDITS_ABI, 'finalizeStateAudit', subId);
  }

  // ── quorum audits ──────────────────────────────────────────────────

  async assignedAuditors(epoch: number | bigint, agentId: number | bigint, moduleIdx: number): Promise<string[]> {
    const list = await this._quorum().getFunction('assignedAuditors')(BigInt(epoch), BigInt(agentId), moduleIdx) as string[];
    return [...list].map((address) => getAddress(address));
  }

  async standbyAuditors(epoch: number | bigint, agentId: number | bigint, moduleIdx: number): Promise<string[]> {
    const list = await this._quorum().getFunction('standbyAuditors')(BigInt(epoch), BigInt(agentId), moduleIdx) as string[];
    return [...list].map((address) => getAddress(address));
  }

  /** How many standby auditors may report in `epoch` now (0, 1 or 2 as the epoch runs out). */
  async activeStandbyCount(epoch: number | bigint): Promise<number> {
    return Number(await this._quorum().getFunction('activeStandbyCount')(BigInt(epoch)));
  }

  async canReport(epoch: number | bigint, agentId: number | bigint, moduleIdx: number, auditor: string): Promise<boolean> {
    return Boolean(await this._quorum().getFunction('canReport')(BigInt(epoch), BigInt(agentId), moduleIdx, getAddress(auditor)));
  }

  async isApprovedAt(auditor: string, epoch: number | bigint): Promise<boolean> {
    return Boolean(await this._quorum().getFunction('isApprovedAt')(getAddress(auditor), BigInt(epoch)));
  }

  async auditorSetAt(epoch: number | bigint): Promise<string[]> {
    const list = await this._quorum().getFunction('auditorSetAt')(BigInt(epoch)) as string[];
    return [...list].map((address) => getAddress(address));
  }

  /** The probe message as the contract computes it (one `eth_call`; `activityProbeMessageHash` computes it offline). */
  async probeMessageHash(epoch: number | bigint, auditor: string, agentId: number | bigint, channelId: string): Promise<string> {
    return String(await this._quorum().getFunction('probeMessageHash')(BigInt(epoch), getAddress(auditor), BigInt(agentId), channelId));
  }

  async quorumParams(): Promise<QuorumParams> {
    const quorum = this._quorum();
    const [size, bad, good, minSpend, credits, bonus] = await Promise.all([
      quorum.getFunction('quorumSize')(),
      quorum.getFunction('requiredBadReports')(),
      quorum.getFunction('requiredGoodReports')(),
      quorum.getFunction('minProbeSpend')(),
      quorum.getFunction('creditsPerObservation')(),
      quorum.getFunction('confirmedBadBonusCredits')(),
    ]);
    return {
      quorumSize: Number(size), requiredBadReports: Number(bad), requiredGoodReports: Number(good),
      minProbeSpend: BigInt(minSpend), creditsPerObservation: Number(credits), confirmedBadBonusCredits: Number(bonus),
    };
  }

  /** What `auditor` reported for a seller and module in `epoch` under the module's current config. */
  async observation(epoch: number | bigint, agentId: number | bigint, moduleIdx: number, auditor: string): Promise<ActivityVerdict> {
    const quorum = this._quorum();
    const key = String(await quorum.getFunction('observationKey')(BigInt(epoch), BigInt(agentId), moduleIdx));
    return Number(await quorum.getFunction('observations')(key, getAddress(auditor))) as ActivityVerdict;
  }

  async quorumProgress(epoch: number | bigint, agentId: number | bigint, moduleIdx: number): Promise<QuorumProgress> {
    const quorum = this._quorum();
    const key = String(await quorum.getFunction('observationKey')(BigInt(epoch), BigInt(agentId), moduleIdx));
    const [bad, good, badConfirmed, goodRecorded] = await Promise.all([
      quorum.getFunction('badReports')(BigInt(epoch), BigInt(agentId), moduleIdx),
      quorum.getFunction('goodReports')(key),
      quorum.getFunction('badConfirmed')(key),
      quorum.getFunction('goodRecorded')(key),
    ]);
    return { key, badReports: BigInt(bad), goodReports: BigInt(good), badConfirmed: Boolean(badConfirmed), goodRecorded: Boolean(goodRecorded) };
  }

  async usedProbeChannel(channelId: string): Promise<boolean> {
    return Boolean(await this._quorum().getFunction('usedProbeChannel')(channelId));
  }

  /** Checks the input as the contract would, then submits the observation. */
  submitObservation(signer: AbstractSigner, input: SubmitObservationInput): Promise<string> {
    const args = observationArgs(input);
    return this._writer(this.quorumAuditsAddress).write(signer, ACTIVITY_QUORUM_AUDITS_ABI, 'submitObservation', ...args);
  }

  /** Simulates `submitObservation` as `from` (an `eth_call`). */
  async simulateObservation(from: string, input: SubmitObservationInput): Promise<void> {
    await this._quorum().getFunction('submitObservation').staticCall(...observationArgs(input), { from: getAddress(from) });
  }

  /** `ObservationSubmitted` logs, optionally for one epoch, agent and auditor. */
  async queryObservations(
    filter: { epoch?: number | bigint; agentId?: number | bigint; auditor?: string } = {},
    fromBlock?: number,
    toBlock: number | 'latest' = 'latest',
  ): Promise<ActivityObservationEvent[]> {
    const quorum = this._quorum();
    const event = quorum.filters.ObservationSubmitted!(
      filter.epoch === undefined ? null : BigInt(filter.epoch),
      filter.agentId === undefined ? null : BigInt(filter.agentId),
      filter.auditor === undefined ? null : getAddress(filter.auditor),
    );
    const logs = await this._scan(quorum, event, fromBlock, toBlock);
    return logs.flatMap((log) => {
      if (!(log instanceof EventLog)) return [];
      const a = log.args;
      return [{
        epoch: BigInt(a[0]), agentId: BigInt(a[1]), auditor: getAddress(String(a[2])), moduleIdx: Number(a[3]),
        verdict: Number(a[4]) as ActivityVerdict, serviceId: String(a[5]), evidenceHash: String(a[6]),
        evidenceUri: String(a[7]), blockNumber: log.blockNumber, transactionHash: log.transactionHash,
      }];
    });
  }

  // ── rewards (results layer, for the quorum audit) ──────────────────

  /** `AntseedVerificationResults` address (configured, or read from the quorum contract). */
  resultsAddress(): Promise<string> {
    if (this._config.resultsAddress) return Promise.resolve(getAddress(this._config.resultsAddress));
    this._resultsAddress ??= (async () => getAddress(String(await this._quorum().getFunction('results')())))();
    this._resultsAddress.catch(() => { this._resultsAddress = null; });
    return this._resultsAddress;
  }

  async resultsClient(): Promise<VerificationResultsClient> {
    return new VerificationResultsClient({
      rpcUrl: this._config.rpcUrl,
      ...(this._config.fallbackRpcUrls ? { fallbackRpcUrls: this._config.fallbackRpcUrls } : {}),
      contractAddress: await this.resultsAddress(),
      ...(this._config.evmChainId === undefined ? {} : { evmChainId: this._config.evmChainId }),
      // Reward claims wait for their receipts as long as this client's own writes do.
      ...(this._config.receiptWaitLimitMs === undefined ? {} : { receiptWaitLimitMs: this._config.receiptWaitLimitMs }),
    }).withProvider(this._provider);
  }

  async pendingAuditorReward(auditor: string, epoch: number | bigint): Promise<bigint> {
    return (await this.resultsClient()).pendingAuditorReward(this.quorumAuditsAddress, auditor, epoch);
  }

  async claimAuditorRewards(signer: AbstractSigner, epochs: readonly (number | bigint)[]): Promise<string[]> {
    return (await this.resultsClient()).claimAuditorRewards(signer, this.quorumAuditsAddress, epochs);
  }

  async auditCredits(auditor: string, epoch: number | bigint): Promise<AuditorCredits> {
    return (await this.resultsClient()).auditCredits(this.quorumAuditsAddress, auditor, epoch);
  }

  async rewardSettings(epoch?: number | bigint): Promise<AuditRewardSettings> {
    return (await this.resultsClient()).rewardSettings(this.quorumAuditsAddress, epoch);
  }

  // ── internal ───────────────────────────────────────────────────────

  private async _scan(
    contract: Contract,
    event: Parameters<Contract['queryFilter']>[0],
    fromBlock: number | undefined,
    toBlock: number | 'latest',
  ): Promise<Awaited<ReturnType<Contract['queryFilter']>>> {
    const from = resolveScanFromBlock(fromBlock, this._config.deploymentBlock, 'activity audits contracts');
    const openEnded = toBlock === 'latest';
    const to = openEnded ? await this._provider.getBlockNumber() : toBlock;
    return queryInBlockChunks(
      from,
      to,
      (start, end) => contract.queryFilter(event, start, end),
      { chunkBlocks: this._config.logQueryChunkBlocks, openEnded },
    );
  }
}

function witnessMethod(rule: ActivityStateRule): 'addCaptiveWitnessChunk' | 'addEstablishedWitnessChunk' {
  if (rule === ACTIVITY_STATE_RULE.CAPTIVE_BASE) return 'addCaptiveWitnessChunk';
  if (rule === ACTIVITY_STATE_RULE.ESTABLISHED_BUYERS) return 'addEstablishedWitnessChunk';
  throw new Error(`No witness for state rule ${rule}`);
}

const STATE_AUDITS_INTERFACE = new Interface(ACTIVITY_STATE_AUDITS_ABI);

/** The submission id of the `StateAuditStaged` log `stateAudits` emitted among `logs`, if any. */
export function stagedSubmissionId(
  logs: readonly { address: string; topics: readonly string[]; data: string }[],
  stateAudits: string,
): string | null {
  const target = getAddress(stateAudits);
  for (const log of logs) {
    if (getAddress(log.address) !== target) continue;
    const parsed = STATE_AUDITS_INTERFACE.parseLog({ topics: [...log.topics], data: log.data });
    if (parsed?.name === 'StateAuditStaged') return String(parsed.args[0]);
  }
  return null;
}

const ZERO_BYTES32 = '0x' + '00'.repeat(32);

/** The `submitObservation` arguments, after the checks the contract would revert on. */
export function observationArgs(input: SubmitObservationInput): unknown[] {
  if (input.verdict !== ACTIVITY_VERDICT.GOOD && input.verdict !== ACTIVITY_VERDICT.BAD) {
    throw new Error('An observation is GOOD or BAD.');
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(input.serviceId) || input.serviceId === ZERO_BYTES32) {
    throw new Error('serviceId must be a non-zero bytes32.');
  }
  if (BigInt(input.agentId) <= 0n) throw new Error('agentId must be a registered agent id (above 0).');
  if (BigInt(input.epoch) < 0n) throw new Error('epoch must not be negative.');
  if (!Number.isInteger(input.moduleIdx) || input.moduleIdx < 0 || input.moduleIdx >= ACTIVITY_MAX_MODULES) {
    throw new Error(`moduleIdx must be an integer from 0 to ${ACTIVITY_MAX_MODULES - 1}.`);
  }
  if (input.evidenceHash !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(input.evidenceHash)) {
    throw new Error('evidenceHash must be a bytes32 hex string.');
  }
  const evidenceUri = input.evidenceUri ?? '';
  if (!isValidActivityEvidenceUri(evidenceUri)) {
    throw new Error('Evidence link must be an ipfs:// or https:// link of at most 200 bytes without spaces, quotes or markup.');
  }
  const evidenceHash = input.evidenceHash ?? ZERO_BYTES32;
  if (input.verdict === ACTIVITY_VERDICT.BAD) {
    if (evidenceHash === ZERO_BYTES32 || evidenceUri === '') throw new Error('A BAD observation needs an evidence hash and link.');
  } else if (!input.probeProof) {
    throw new Error('A GOOD observation needs a probe proof.');
  }
  return [
    BigInt(input.epoch),
    BigInt(input.agentId),
    input.moduleIdx,
    input.verdict,
    input.serviceId,
    evidenceHash,
    evidenceUri,
    input.verdict === ACTIVITY_VERDICT.GOOD ? input.probeProof : '0x',
  ];
}
