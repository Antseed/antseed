import { getAddress, type AbstractSigner } from 'ethers';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedAuditorRegistry`: who may act in which verification module, per epoch. Roles are bits of a
 * mask; a module checks `canActAt(auditor, epoch, its role)`. Payouts (where an auditor's credits go)
 * and the revocation nonce (moved by any role removal, resetting every open report round) are
 * checkpointed per epoch. Owner setters are not part of this client.
 */
export const AUDITOR_REGISTRY_ABI = [
  'function actorsAt(uint256 epoch, uint32 roleMask) view returns (address[])',
  'function auditorAt(uint256 index) view returns (address)',
  'function auditorCount() view returns (uint256)',
  'function auditorProfile(address auditor) view returns ((string name, string iconUri, string url))',
  'function backendAt(uint256 epoch) view returns (address)',
  'function canActAt(address auditor, uint256 epoch, uint32 requiredRole) view returns (bool)',
  'function currentEpoch() view returns (uint256)',
  'function emissionsGate() view returns (address)',
  'function hasRoleAt(address auditor, uint256 epoch, uint32 roleMask) view returns (bool)',
  'function isListed(address auditor) view returns (bool)',
  'function MAX_AUDITORS() view returns (uint256)',
  'function MAX_PROFILE_NAME_BYTES() view returns (uint256)',
  'function MAX_PROFILE_URI_BYTES() view returns (uint256)',
  'function payoutOf(address auditor) view returns (address)',
  'function payoutOfAt(address auditor, uint256 epoch) view returns (address)',
  'function revocationNonce() view returns (uint256)',
  'function revocationNonceAt(uint256 epoch) view returns (uint256)',
  'function ROLE_BILLING() view returns (uint32)',
  'function ROLE_FRAUD_PROVER() view returns (uint32)',
  'function ROLE_KBF() view returns (uint32)',
  'function ROLE_STATE_WITNESS() view returns (uint32)',
  'function ROLE_TEE_ATTESTATION() view returns (uint32)',
  'function roles(address auditor) view returns (uint32 roleMask)',
  'function rolesAt(address auditor, uint256 epoch) view returns (uint32)',
  'function rosterAt(uint256 epoch, uint32 roleMask) view returns (address[])',
  'function setAuditorPayout(address auditor, address newPayout)',
  'function setAuditorProfile(string name, string iconUri, string url)',
  'event AuditorPayoutSet(address indexed auditor, address indexed payout, uint256 fromEpoch)',
  'event AuditorProfileSet(address indexed auditor, string name, string iconUri, string url)',
  'event AuditorRolesSet(address indexed auditor, uint32 roleMask, uint256 revocationNonce)',
  'event BackendSet(address indexed backend, uint256 fromEpoch)',
  'error CheckpointUnorderedInsertion()',
  'error GateMismatch()',
  'error InvalidAddress()',
  'error InvalidProfile()',
  'error InvalidUri()',
  'error InvalidValue()',
  'error NotAuthorized()',
  'error TooManyAuditors()',
] as const;

/** `AntseedAuditorRegistry.ROLE_*`: the role bits of the current modules. */
export const AUDITOR_ROLE = {
  KBF: 1 << 0,
  STATE_WITNESS: 1 << 1,
  FRAUD_PROVER: 1 << 2,
  TEE_ATTESTATION: 1 << 3,
  BILLING: 1 << 4,
} as const;

export interface V2AuditorProfile {
  name: string;
  iconUri: string;
  url: string;
}

export class AuditorRegistryClient extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, AUDITOR_REGISTRY_ABI);
  }

  async currentEpoch(): Promise<bigint> { return this.readOne<bigint>('currentEpoch'); }
  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  async roles(auditor: string): Promise<number> { return Number(await this.readOne('roles', auditor)); }
  async rolesAt(auditor: string, epoch: number | bigint): Promise<number> { return Number(await this.readOne('rolesAt', auditor, big(epoch))); }
  async hasRoleAt(auditor: string, epoch: number | bigint, roleMask: number): Promise<boolean> {
    return Boolean(await this.readOne('hasRoleAt', auditor, big(epoch), roleMask));
  }
  /** Whether `auditor` may act in `epoch` with `requiredRole` (its roles now, or the backend set for `epoch`). */
  async canActAt(auditor: string, epoch: number | bigint, requiredRole: number): Promise<boolean> {
    return Boolean(await this.readOne('canActAt', auditor, big(epoch), requiredRole));
  }
  /** Listed auditors holding any bit of `roleMask` in `epoch`, as the registry orders them. */
  async rosterAt(epoch: number | bigint, roleMask: number): Promise<string[]> {
    return (await this.readOne<string[]>('rosterAt', big(epoch), roleMask)).map((address) => getAddress(address));
  }
  /** Addresses that may sign for `roleMask` in `epoch` (auditors, plus the backend when one is set). */
  async actorsAt(epoch: number | bigint, roleMask: number): Promise<string[]> {
    return (await this.readOne<string[]>('actorsAt', big(epoch), roleMask)).map((address) => getAddress(address));
  }
  async backendAt(epoch: number | bigint): Promise<string> { return getAddress(await this.readOne<string>('backendAt', big(epoch))); }
  async revocationNonce(): Promise<bigint> { return this.readOne<bigint>('revocationNonce'); }
  async revocationNonceAt(epoch: number | bigint): Promise<bigint> { return this.readOne<bigint>('revocationNonceAt', big(epoch)); }
  /** Where `auditor`'s credits go now. */
  async payoutOf(auditor: string): Promise<string> { return getAddress(await this.readOne<string>('payoutOf', auditor)); }
  /** Where `auditor`'s credits for `epoch` go (a change applies from the next epoch). */
  async payoutOfAt(auditor: string, epoch: number | bigint): Promise<string> {
    return getAddress(await this.readOne<string>('payoutOfAt', auditor, big(epoch)));
  }
  async auditorProfile(auditor: string): Promise<V2AuditorProfile> {
    const [profile] = await this.read('auditorProfile', auditor);
    return { name: String(profile[0]), iconUri: String(profile[1]), url: String(profile[2]) };
  }
  async auditorCount(): Promise<number> { return Number(await this.readOne('auditorCount')); }
  async auditorAt(index: number): Promise<string> { return getAddress(await this.readOne<string>('auditorAt', index)); }
  async isListed(auditor: string): Promise<boolean> { return Boolean(await this.readOne('isListed', auditor)); }

  setAuditorProfile(signer: AbstractSigner, profile: V2AuditorProfile): Promise<VerificationWriteResult> {
    return this.write(signer, 'setAuditorProfile', profile.name, profile.iconUri, profile.url);
  }
  /** Sends `auditor`'s future credits to `payout` from the next epoch (the auditor or its payout signs). */
  setAuditorPayout(signer: AbstractSigner, auditor: string, payout: string): Promise<VerificationWriteResult> {
    return this.write(signer, 'setAuditorPayout', auditor, payout);
  }
}
