import { getAddress, type AbstractSigner } from 'ethers';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedVerificationRegistry`: the module slots and what they add up to per agent. The live
 * settlement multipliers (`agentMultipliers`) come from every enabled module's live effect within its
 * slot's guardrails; `agentClaimBps` is the frozen claim share of a finished epoch. The registry also
 * owns the audit window (`isAuditWindowOpen`: the epoch itself plus `graceSeconds` of the next).
 */
export const VERIFICATION_REGISTRY_ABI = [
  'function agentActiveMask(uint256 agentId) view returns (uint16)',
  'function agentClaimBps(uint256 agentId, uint256 epoch) view returns (uint16)',
  'function agentMultipliers(uint256 agentId) view returns (uint16 sellerBps, uint16 buyerBps, bool anyFault)',
  'function BPS() view returns (uint256)',
  'function claimableAt(uint256 epoch) view returns (bool)',
  'function claimConfigAt(uint8 slotIdx, uint256 epoch) view returns (address module, bool enabled, uint16 minSellerCapBps)',
  'function claimDelayEpochs() view returns (uint8)',
  'function currentEpoch() view returns (uint256)',
  'function emissionsGate() view returns (address)',
  'function epochDuration() view returns (uint256)',
  'function epochStartTime(uint256 epoch) view returns (uint256)',
  'function genesis() view returns (uint256)',
  'function graceSeconds() view returns (uint32)',
  'function highestFinalizedEpochPlusOne() view returns (uint256)',
  'function isAuditWindowOpen(uint256 auditedEpoch) view returns (bool)',
  'function isDisqualifiedAt(uint256 epoch, uint256 agentId) view returns (bool)',
  'function MAX_CLAIM_DELAY_EPOCHS() view returns (uint8)',
  'function MAX_GOOD_BONUS_BPS() view returns (uint16)',
  'function MAX_MODULE_CALL_GAS() view returns (uint32)',
  'function MAX_MODULES() view returns (uint8)',
  'function MAX_VALIDITY_EPOCHS() view returns (uint8)',
  'function maxTotalBonusBps() view returns (uint16)',
  'function MIN_MODULE_CALL_GAS() view returns (uint32)',
  'function moduleCallGasLimit() view returns (uint32)',
  'function moduleSlot(uint8 slotIdx) view returns ((address module, bool enabled, uint16 minSellerCapBps, uint16 minBuyerCapBps, uint16 maxSellerBonusBps, uint16 maxBuyerBonusBps, bool canRevokeBonuses, bool canDisqualifyStanding))',
  'function moduleSlotPlusOne(address module) view returns (uint8 slotPlusOne)',
  'function pruneInactive(uint8 slotIdx, uint256 agentId) returns (bool pruned)',
  'function settlementMultipliers(uint256 agentId) view returns (uint16, uint16)',
  'function syncActive(uint8 slotIdx, uint256 agentId) returns (bool marked)',
  'function voidedClaimSlots(uint256 epoch) view returns (uint16 slots)',
  'event AgentMarkedActive(uint256 indexed agentId, uint8 indexed slotIdx)',
  'event AgentPrunedInactive(uint256 indexed agentId, uint8 indexed slotIdx)',
  'event ClaimDelayEpochsSet(uint8 claimDelayEpochs)',
  'event ClaimSlotVoided(uint8 indexed slotIdx, uint256 indexed epoch)',
  'event FinalizedEpochFloorSet(uint256 highestFinalizedEpochPlusOne)',
  'event GraceSecondsSet(uint32 graceSeconds)',
  'event MaxTotalBonusBpsSet(uint16 maxTotalBonusBps)',
  'event ModuleCallGasLimitSet(uint32 gasLimit)',
  'event ModuleConfigured(uint8 indexed slotIdx, address indexed module, (address module, bool enabled, uint16 minSellerCapBps, uint16 minBuyerCapBps, uint16 maxSellerBonusBps, uint16 maxBuyerBonusBps, bool canRevokeBonuses, bool canDisqualifyStanding) slot)',
  'event ModuleRemoved(uint8 indexed slotIdx, address indexed module)',
  'error CheckpointUnorderedInsertion()',
  'error InsufficientGas()',
  'error InvalidAddress()',
  'error InvalidSlot()',
  'error InvalidValue()',
  'error ModuleInOtherSlot()',
  'error NotModule()',
] as const;

/** `AntseedVerificationPointsPolicyV2`: applies the registry's multipliers to settlement points while active. */
export const VERIFICATION_POINTS_POLICY_V2_ABI = [
  'function BPS() view returns (uint256)',
  'function points(bytes32, address, address seller, uint256 sellerPoints, uint256 buyerPoints) view returns (uint256, uint256)',
  'function policyActive() view returns (bool)',
  'function sellerPools() view returns (address)',
  'function verificationRegistry() view returns (address)',
  'event PolicyActiveSet(bool active)',
  'error InvalidAddress()',
] as const;

export interface ModuleSlot {
  module: string;
  enabled: boolean;
  minSellerCapBps: number;
  minBuyerCapBps: number;
  maxSellerBonusBps: number;
  maxBuyerBonusBps: number;
  canRevokeBonuses: boolean;
  canDisqualifyStanding: boolean;
}

export interface AgentMultipliers {
  /** Seller points multiplier, basis points (10,000 = unchanged). */
  sellerBps: number;
  /** Buyer points multiplier on this seller's settlements, basis points. */
  buyerBps: number;
  /** Whether a module with `canRevokeBonuses` holds a live fault on the agent. */
  anyFault: boolean;
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export class VerificationRegistryClient extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, VERIFICATION_REGISTRY_ABI);
  }

  async currentEpoch(): Promise<bigint> { return this.readOne<bigint>('currentEpoch'); }
  async genesis(): Promise<bigint> { return this.readOne<bigint>('genesis'); }
  async epochDuration(): Promise<bigint> { return this.readOne<bigint>('epochDuration'); }
  async epochStartTime(epoch: number | bigint): Promise<bigint> { return this.readOne<bigint>('epochStartTime', big(epoch)); }
  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  async graceSeconds(): Promise<number> { return Number(await this.readOne('graceSeconds')); }
  async claimDelayEpochs(): Promise<number> { return Number(await this.readOne('claimDelayEpochs')); }
  /** Whether a module may still record results for `auditedEpoch` (the epoch, plus the grace of the next). */
  async isAuditWindowOpen(auditedEpoch: number | bigint): Promise<boolean> {
    return Boolean(await this.readOne('isAuditWindowOpen', big(auditedEpoch)));
  }
  /** Whether `epoch`'s claim shares are final. */
  async claimableAt(epoch: number | bigint): Promise<boolean> { return Boolean(await this.readOne('claimableAt', big(epoch))); }
  /** The agent's claim share of `epoch` in basis points, as the claim gate reads it. */
  async agentClaimBps(agentId: number | bigint, epoch: number | bigint): Promise<number> {
    return Number(await this.readOne('agentClaimBps', big(agentId), big(epoch)));
  }
  async isDisqualifiedAt(epoch: number | bigint, agentId: number | bigint): Promise<boolean> {
    return Boolean(await this.readOne('isDisqualifiedAt', big(epoch), big(agentId)));
  }
  /** (sellerBps, buyerBps) the points policy applies to the agent's next settlement. */
  async settlementMultipliers(agentId: number | bigint): Promise<{ sellerBps: number; buyerBps: number }> {
    const [seller, buyer] = await this.read('settlementMultipliers', big(agentId));
    return { sellerBps: Number(seller), buyerBps: Number(buyer) };
  }
  async agentMultipliers(agentId: number | bigint): Promise<AgentMultipliers> {
    const [sellerBps, buyerBps, anyFault] = await this.read('agentMultipliers', big(agentId));
    return { sellerBps: Number(sellerBps), buyerBps: Number(buyerBps), anyFault: Boolean(anyFault) };
  }
  async agentActiveMask(agentId: number | bigint): Promise<number> { return Number(await this.readOne('agentActiveMask', big(agentId))); }
  async moduleSlot(slotIdx: number): Promise<ModuleSlot> {
    const [slot] = await this.read('moduleSlot', slotIdx);
    return {
      module: getAddress(String(slot[0])),
      enabled: Boolean(slot[1]),
      minSellerCapBps: Number(slot[2]),
      minBuyerCapBps: Number(slot[3]),
      maxSellerBonusBps: Number(slot[4]),
      maxBuyerBonusBps: Number(slot[5]),
      canRevokeBonuses: Boolean(slot[6]),
      canDisqualifyStanding: Boolean(slot[7]),
    };
  }
  /** The slot `module` sits in, or null when it is in none (`moduleSlotPlusOne` is 0). */
  async slotOf(module: string): Promise<number | null> {
    const plusOne = Number(await this.readOne('moduleSlotPlusOne', module));
    return plusOne === 0 ? null : plusOne - 1;
  }
  async maxModules(): Promise<number> { return Number(await this.readOne('MAX_MODULES')); }
  async voidedClaimSlots(epoch: number | bigint): Promise<number> { return Number(await this.readOne('voidedClaimSlots', big(epoch))); }
  /** Every configured slot, in slot order. */
  async moduleSlots(): Promise<Array<ModuleSlot & { slot: number }>> {
    const count = await this.maxModules();
    const slots = await Promise.all(Array.from({ length: count }, (_, slot) => this.moduleSlot(slot)));
    return slots.flatMap((slot, index) => (slot.module === getAddress(ZERO_ADDRESS) ? [] : [{ ...slot, slot: index }]));
  }

  /** Marks the agent active in a slot whose module has a live effect on it (permissionless). */
  syncActive(signer: AbstractSigner, slotIdx: number, agentId: number | bigint): Promise<VerificationWriteResult> {
    return this.write(signer, 'syncActive', slotIdx, big(agentId));
  }
  /** Drops the agent from a slot whose module no longer has an effect on it (permissionless). */
  pruneInactive(signer: AbstractSigner, slotIdx: number, agentId: number | bigint): Promise<VerificationWriteResult> {
    return this.write(signer, 'pruneInactive', slotIdx, big(agentId));
  }
}

export class VerificationPointsPolicyV2Client extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, VERIFICATION_POINTS_POLICY_V2_ABI);
  }

  async policyActive(): Promise<boolean> { return Boolean(await this.readOne('policyActive')); }
  async verificationRegistry(): Promise<string> { return getAddress(await this.readOne<string>('verificationRegistry')); }
  async sellerPools(): Promise<string> { return getAddress(await this.readOne<string>('sellerPools')); }
  /** The points a settlement of `seller` accrues once the policy applies (seller, buyer). */
  async points(seller: string, sellerPoints: bigint, buyerPoints: bigint): Promise<{ sellerPoints: bigint; buyerPoints: bigint }> {
    const [s, b] = await this.read('points', `0x${'00'.repeat(32)}`, ZERO_ADDRESS, seller, sellerPoints, buyerPoints);
    return { sellerPoints: BigInt(s), buyerPoints: BigInt(b) };
  }
}
