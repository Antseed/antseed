import { getAddress, type AbstractSigner } from 'ethers';
import { validateAuditorProfile, type AuditorProfile } from './common.js';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedAuditorRoster`: who may audit. The owner sets each auditor's role mask, which applies at once and
 * in every epoch, so the per-epoch role reads ignore their epoch. Payouts (where an auditor's credits go)
 * change from the next epoch on, and an address other than the auditor has to accept first. Removing a role moves `revocationNonce`, which resets every open report round.
 */
export const AUDITOR_ROSTER_ABI = [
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
  'function pendingAuditorPayout(address auditor) view returns (address pendingPayout)',
  'function payoutOfAt(address auditor, uint256 epoch) view returns (address)',
  'function revocationNonce() view returns (uint256)',
  'function revocationNonceAt(uint256) view returns (uint256)',
  'function ROLE_BILLING() view returns (uint32)',
  'function ROLE_FRAUD_PROVER() view returns (uint32)',
  'function ROLE_KBF() view returns (uint32)',
  'function ROLE_STATE_WITNESS() view returns (uint32)',
  'function ROLE_TEE_ATTESTATION() view returns (uint32)',
  'function roles(address auditor) view returns (uint32 roleMask)',
  'function rolesAt(address auditor, uint256) view returns (uint32)',
  'function rosterAt(uint256, uint32 roleMask) view returns (address[])',
  'function acceptAuditorPayout(address auditor)',
  'function clearAuditorProfile(address auditor)',
  'function proposeAuditorPayout(address auditor, address newPayout)',
  'function setAuditorPayout(address auditor, address newPayout)',
  'function setAuditorProfile(string name, string iconUri, string url)',
  'function setAuditorRoles(address auditor, uint32 roleMask)',
  'event AuditorPayoutProposed(address indexed auditor, address indexed pendingPayout)',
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

/** `AntseedAuditorRoster.ROLE_*`: the role bits of current and planned audits. */
export const AUDITOR_ROLE = {
  KBF: 1 << 0,
  STATE_WITNESS: 1 << 1,
  FRAUD_PROVER: 1 << 2,
  TEE_ATTESTATION: 1 << 3,
  BILLING: 1 << 4,
} as const;

export class AuditorRosterClient extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, AUDITOR_ROSTER_ABI);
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
  async rosterAt(epoch: number | bigint, roleMask: number): Promise<string[]> {
    return (await this.readOne<string[]>('rosterAt', big(epoch), roleMask)).map((address) => getAddress(address));
  }
  async auditorCount(): Promise<number> { return Number(await this.readOne('auditorCount')); }
  async auditorAt(index: number): Promise<string> { return getAddress(await this.readOne<string>('auditorAt', index)); }
  async isListed(auditor: string): Promise<boolean> { return Boolean(await this.readOne('isListed', auditor)); }
  async revocationNonce(): Promise<bigint> { return this.readOne<bigint>('revocationNonce'); }
  /** Where `auditor`'s credits go now. */
  async payoutOf(auditor: string): Promise<string> { return getAddress(await this.readOne<string>('payoutOf', auditor)); }
  /** Where `auditor`'s credits for `epoch` go (a change applies from the next epoch). */
  async payoutOfAt(auditor: string, epoch: number | bigint): Promise<string> {
    return getAddress(await this.readOne<string>('payoutOfAt', auditor, big(epoch)));
  }
  /** The payout address proposed for `auditor` that has not accepted yet; the zero address for none. */
  async pendingAuditorPayout(auditor: string): Promise<string> {
    return getAddress(await this.readOne<string>('pendingAuditorPayout', auditor));
  }
  async auditorProfile(auditor: string): Promise<AuditorProfile> {
    const [profile] = await this.read('auditorProfile', auditor);
    return { name: String(profile[0]), iconUri: String(profile[1]), url: String(profile[2]) };
  }

  /** Sets the signing auditor's own profile; throws before sending when the roster would reject it. */
  async setAuditorProfile(signer: AbstractSigner, profile: AuditorProfile): Promise<VerificationWriteResult> {
    validateAuditorProfile(profile);
    return this.write(signer, 'setAuditorProfile', profile.name, profile.iconUri, profile.url);
  }
  /**
   * Proposes `payout` for `auditor`'s credits (its latest payout address or the owner signs); the zero address
   * cancels. Nothing changes until `payout` calls `acceptAuditorPayout`.
   */
  proposeAuditorPayout(signer: AbstractSigner, auditor: string, payout: string): Promise<VerificationWriteResult> {
    return this.write(signer, 'proposeAuditorPayout', auditor, payout);
  }
  /** The proposed payout address signs: `auditor`'s credits go to it from the next epoch. */
  acceptAuditorPayout(signer: AbstractSigner, auditor: string): Promise<VerificationWriteResult> {
    return this.write(signer, 'acceptAuditorPayout', auditor);
  }
  /**
   * Sends `auditor`'s credits to `payout` without its consent: the owner to any address (at once for an auditor
   * that never held a role), `auditor`'s latest payout address only back to `auditor`.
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
}
