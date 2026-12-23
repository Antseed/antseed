import { ZeroAddress, getAddress, type AbstractSigner } from 'ethers';
import { validateAuditorProfile, type AuditorProfile } from './common.js';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedAuditorRegistry`: who may audit. The owner sets each auditor's role mask, which applies at once and
 * in every epoch, so the per-epoch role reads ignore their epoch. Only the owner sets payouts (where an
 * auditor's credits go); a change applies from the next epoch on, or at once for an auditor that never held a
 * role. Removing a role moves `revocationNonce`, which resets every open report round.
 */
export const AUDITOR_REGISTRY_ABI = [
  'function actorsAt(uint256, uint32 roleMask) view returns (address[])',
  'function auditorAt(uint256 index) view returns (address)',
  'function auditorCount() view returns (uint256)',
  'function auditorProfile(address auditor) view returns ((string name, string iconUri, string url))',
  'function canActAt(address auditor, uint256, uint32 requiredRole) view returns (bool)',
  'function currentEpoch() view returns (uint256)',
  'function emissionsGate() view returns (address)',
  'function hasRoleAt(address auditor, uint256, uint32 roleMask) view returns (bool)',
  'function isListed(address auditor) view returns (bool)',
  'function MAX_AUDITORS() view returns (uint256)',
  'function MAX_PROFILE_NAME_BYTES() view returns (uint256)',
  'function MAX_PROFILE_URI_BYTES() view returns (uint256)',
  'function payoutOf(address auditor) view returns (address)',
  'function payoutOfAt(address auditor, uint256 epoch) view returns (address)',
  'function revocationNonce() view returns (uint256)',
  'function revocationNonceAt(uint256) view returns (uint256)',
  'function ROLE_BILLING() view returns (uint32)',
  'function ROLE_KBF() view returns (uint32)',
  'function ROLE_TEE_ATTESTATION() view returns (uint32)',
  'function roles(address auditor) view returns (uint32 roleMask)',
  'function rolesAt(address auditor, uint256) view returns (uint32)',
  'function auditorsAt(uint256, uint32 roleMask) view returns (address[])',
  'function clearAuditorProfile(address auditor)',
  'function setAuditorPayout(address auditor, address newPayout)',
  'function setAuditorProfile(string name, string iconUri, string url)',
  'function setAuditorRoles(address auditor, uint32 roleMask)',
  'event AuditorPayoutSet(address indexed auditor, address indexed payout, uint256 fromEpoch)',
  'event AuditorProfileSet(address indexed auditor, string name, string iconUri, string url)',
  'event AuditorRolesSet(address indexed auditor, uint32 roleMask, uint256 revocationNonce)',
  'error CheckpointUnorderedInsertion()',
  'error InvalidAddress()',
  'error InvalidProfile()',
  'error InvalidUri()',
  'error InvalidValue()',
  'error NotAuthorized()',
  'error OwnableUnauthorizedAccount(address account)',
  'error TooManyAuditors()',
] as const;

/** `AntseedAuditorRegistry.ROLE_*`: the role bits of current and planned audits. */
export const AUDITOR_ROLE = {
  KBF: 1 << 0,
  TEE_ATTESTATION: 1 << 1,
  BILLING: 1 << 2,
} as const;

export interface AuditorRolesSetEvent {
  auditor: string;
  roleMask: number;
  revocationNonce: bigint;
  blockNumber: number;
  logIndex: number;
  transactionHash: string;
}

export class AuditorRegistryClient extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, AUDITOR_REGISTRY_ABI);
  }

  async currentEpoch(): Promise<bigint> { return this.readOne<bigint>('currentEpoch'); }
  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  /** `auditor`'s role mask now; 0 when it has none. */
  async roles(auditor: string): Promise<number> { return Number(await this.readOne('roles', auditor)); }
  async rolesAt(auditor: string, epoch: number | bigint): Promise<number> { return Number(await this.readOne('rolesAt', auditor, big(epoch))); }
  async hasRoleAt(auditor: string, epoch: number | bigint, roleMask: number): Promise<boolean> {
    return Boolean(await this.readOne('hasRoleAt', auditor, big(epoch), roleMask));
  }
  /** Whether `auditor` may act with `requiredRole`, as a module asks it. */
  async canActAt(auditor: string, epoch: number | bigint, requiredRole: number): Promise<boolean> {
    return Boolean(await this.readOne('canActAt', auditor, big(epoch), requiredRole));
  }
  /** Listed auditors holding every bit of `roleMask`. */
  async auditorsAt(epoch: number | bigint, roleMask: number): Promise<string[]> {
    return (await this.readOne<string[]>('auditorsAt', big(epoch), roleMask)).map((address) => getAddress(address));
  }
  async auditorCount(): Promise<number> { return Number(await this.readOne('auditorCount')); }
  async auditorAt(index: number): Promise<string> { return getAddress(await this.readOne<string>('auditorAt', index)); }
  async isListed(auditor: string): Promise<boolean> { return Boolean(await this.readOne('isListed', auditor)); }
  async revocationNonce(): Promise<bigint> { return this.readOne<bigint>('revocationNonce'); }
  /** `revocationNonce()` at a historical block tag, used to seed partial `AuditorRolesSet` log scans. */
  async revocationNonceAtBlock(blockTag: number | string): Promise<bigint> {
    const data = await this._provider.call({
      to: this._contractAddress,
      data: this.iface.encodeFunctionData('revocationNonce', []),
      blockTag,
    });
    return this.iface.decodeFunctionResult('revocationNonce', data)[0] as bigint;
  }
  /** Where `auditor`'s credits go now. */
  async payoutOf(auditor: string): Promise<string> { return getAddress(await this.readOne<string>('payoutOf', auditor)); }
  /** Where `auditor`'s credits for `epoch` go (a change applies from the next epoch); defaults to `auditor`. */
  async payoutOfAt(auditor: string, epoch: number | bigint): Promise<string> {
    const payout = getAddress(await this.readOne<string>('payoutOfAt', auditor, big(epoch)));
    return payout === ZeroAddress ? getAddress(auditor) : payout;
  }
  async auditorProfile(auditor: string): Promise<AuditorProfile> {
    const [profile] = await this.read('auditorProfile', auditor);
    return { name: String(profile[0]), iconUri: String(profile[1]), url: String(profile[2]) };
  }

  /** Sets the signing auditor's own profile; throws before sending when the auditor registry would reject it. */
  async setAuditorProfile(signer: AbstractSigner, profile: AuditorProfile): Promise<VerificationWriteResult> {
    validateAuditorProfile(profile);
    return this.write(signer, 'setAuditorProfile', profile.name, profile.iconUri, profile.url);
  }
  /**
   * Owner only: sends `auditor`'s credits to `payout` from the next epoch on, or at once for an auditor that
   * never held a role.
   */
  setAuditorPayout(signer: AbstractSigner, auditor: string, payout: string): Promise<VerificationWriteResult> {
    return this.write(signer, 'setAuditorPayout', auditor, payout);
  }
  /** Owner only: sets `auditor`'s role mask at once; 0 unlists it. */
  setAuditorRoles(signer: AbstractSigner, auditor: string, roleMask: number): Promise<VerificationWriteResult> {
    return this.write(signer, 'setAuditorRoles', auditor, roleMask);
  }
  /** Owner only: removes `auditor`'s profile. */
  clearAuditorProfile(signer: AbstractSigner, auditor: string): Promise<VerificationWriteResult> {
    return this.write(signer, 'clearAuditorProfile', auditor);
  }

  /** `AuditorRolesSet` logs in block/log order, used to distinguish role revocations from verdict changes. */
  async queryAuditorRolesSet(
    fromBlock?: number,
    toBlock: number | 'latest' = 'latest',
  ): Promise<AuditorRolesSetEvent[]> {
    const logs = await this.queryEvents('AuditorRolesSet', [], fromBlock, toBlock);
    return logs.map((log) => ({
      auditor: getAddress(String(log.args[0])),
      roleMask: Number(log.args[1]),
      revocationNonce: BigInt(log.args[2]),
      blockNumber: log.blockNumber,
      logIndex: log.index,
      transactionHash: log.transactionHash,
    }));
  }
}
