import { Interface, ZeroAddress, ZeroHash, getAddress, type AbstractSigner } from 'ethers';
import type { MulticallRequest } from '../multicall.js';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedVerificationRegistry`: the module slots and what they add up to per agent. The live settlement
 * multipliers (`agentMultipliers`) come from every enabled module's live effect within its slot's guardrails,
 * from the moment a verdict lands. The registry is also the points modifier that applies them to settlements,
 * once its owner turns `policyActive` on. Modules audit only `currentEpoch()`: an epoch closes the second the next
 * one starts.
 */
export const VERIFICATION_REGISTRY_ABI = [
  'function agentMultipliers(uint256 agentId) view returns (uint16 sellerBps, uint16 buyerBps, bool anyFault)',
  'function BPS() view returns (uint256)',
  'function currentEpoch() view returns (uint256)',
  'function emissionsGate() view returns (address)',
  'function enabledSlotsMask() view returns (uint16)',
  'function epochDuration() view returns (uint256)',
  'function epochStartTime(uint256 epoch) view returns (uint256)',
  'function genesis() view returns (uint256)',
  'function MAX_GOOD_BONUS_BPS() view returns (uint16)',
  'function MAX_MODULES() view returns (uint8)',
  'function maxTotalBonusBps() view returns (uint16)',
  'function moduleSlot(uint8 slotIdx) view returns ((address module, bool enabled, uint16 minSellerCapBps, uint16 minBuyerCapBps, uint16 maxSellerBonusBps, uint16 maxBuyerBonusBps, bool canRevokeBonuses))',
  'function moduleSlotPlusOne(address module) view returns (uint8 slotPlusOne)',
  'function points(bytes32, address, address seller, uint256 sellerPoints, uint256 buyerPoints) view returns (uint256, uint256)',
  'function policyActive() view returns (bool)',
  'function sellerPools() view returns (address)',
  'function setPolicyActive(bool active)',
  'function settlementMultipliers(uint256 agentId) view returns (uint16, uint16)',
  'function usageAccounting() view returns (address)',
  'event MaxTotalBonusBpsSet(uint16 maxTotalBonusBps)',
  'event ModuleConfigured(uint8 indexed slotIdx, address indexed module, (address module, bool enabled, uint16 minSellerCapBps, uint16 minBuyerCapBps, uint16 maxSellerBonusBps, uint16 maxBuyerBonusBps, bool canRevokeBonuses) slot)',
  'event ModuleRemoved(uint8 indexed slotIdx, address indexed module)',
  'event PolicyActiveSet(bool active)',
  'error InvalidAddress()',
  'error InvalidSlot()',
  'error InvalidValue()',
  'error ModuleInOtherSlot()',
  'error OwnableUnauthorizedAccount(address account)',
] as const;

const VERIFICATION_REGISTRY_IFACE = new Interface(VERIFICATION_REGISTRY_ABI);

/** Multicall request for `AntseedVerificationRegistry.agentMultipliers(agentId)`. */
export function agentMultipliersRequest(registry: string, agentId: number | bigint): MulticallRequest {
  return { target: registry, iface: VERIFICATION_REGISTRY_IFACE, method: 'agentMultipliers', args: [big(agentId)] };
}

export interface ModuleSlot {
  module: string;
  enabled: boolean;
  minSellerCapBps: number;
  minBuyerCapBps: number;
  maxSellerBonusBps: number;
  maxBuyerBonusBps: number;
  canRevokeBonuses: boolean;
}

export interface SettlementMultipliers {
  /** Seller points multiplier, basis points (10,000 = unchanged). */
  sellerBps: number;
  /** Buyer points multiplier on this seller's settlements, basis points. */
  buyerBps: number;
}

export interface AgentMultipliers extends SettlementMultipliers {
  /** Whether a module with `canRevokeBonuses` holds a live fault on the agent. */
  anyFault: boolean;
}

export class VerificationRegistryClient extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, VERIFICATION_REGISTRY_ABI);
  }

  async currentEpoch(): Promise<bigint> { return this.readOne<bigint>('currentEpoch'); }
  async genesis(): Promise<bigint> { return this.readOne<bigint>('genesis'); }
  async epochDuration(): Promise<bigint> { return this.readOne<bigint>('epochDuration'); }
  async epochStartTime(epoch: number | bigint): Promise<bigint> { return this.readOne<bigint>('epochStartTime', big(epoch)); }
  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  async sellerPools(): Promise<string> { return getAddress(await this.readOne<string>('sellerPools')); }
  async usageAccounting(): Promise<string> { return getAddress(await this.readOne<string>('usageAccounting')); }

  /** Whether the multipliers apply to settlements; while false (shadow mode) points pass unchanged. */
  async policyActive(): Promise<boolean> { return Boolean(await this.readOne('policyActive')); }
  /** The points a settlement of `seller` accrues now (unchanged while the policy is inactive). */
  async points(seller: string, sellerPoints: bigint, buyerPoints: bigint): Promise<{ sellerPoints: bigint; buyerPoints: bigint }> {
    const [s, b] = await this.read('points', ZeroHash, ZeroAddress, seller, sellerPoints, buyerPoints);
    return { sellerPoints: BigInt(s), buyerPoints: BigInt(b) };
  }
  /** The multipliers a settlement applies to the agent while the policy is active. */
  async settlementMultipliers(agentId: number | bigint): Promise<SettlementMultipliers> {
    const [seller, buyer] = await this.read('settlementMultipliers', big(agentId));
    return { sellerBps: Number(seller), buyerBps: Number(buyer) };
  }
  /** The agent's live multipliers, whether or not the policy applies them. */
  async agentMultipliers(agentId: number | bigint): Promise<AgentMultipliers> {
    const [sellerBps, buyerBps, anyFault] = await this.read('agentMultipliers', big(agentId));
    return { sellerBps: Number(sellerBps), buyerBps: Number(buyerBps), anyFault: Boolean(anyFault) };
  }

  /** Bit `i` is set while slot `i` holds an enabled module. */
  async enabledSlotsMask(): Promise<number> { return Number(await this.readOne('enabledSlotsMask')); }
  /** The slot's module and guardrails; an empty slot has the zero address. */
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
    };
  }
  /** One more than the slot `module` sits in; 0 when it is in none. */
  async moduleSlotPlusOne(module: string): Promise<number> { return Number(await this.readOne('moduleSlotPlusOne', module)); }

  /** Owner only: applies the multipliers to settlement points, or stops applying them. */
  setPolicyActive(signer: AbstractSigner, active: boolean): Promise<VerificationWriteResult> {
    return this.write(signer, 'setPolicyActive', active);
  }
}
