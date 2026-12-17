import { getAddress, type AbstractProvider } from 'ethers';
import { VERIFICATION_V2_ADDRESS_KEYS, VERIFICATION_V2_MODULE_KEYS, type VerificationV2Addresses } from '../../chain-config.js';
import { IdentityClient } from '../identity-client.js';
import { AuditorRosterClient } from './auditor-roster-client.js';
import type { VerificationContractClientConfig } from './contract-client.js';
import { KbfAuditsV2Client } from './kbf-audits-v2-client.js';
import { TeeAttestationAuditsClient } from './tee-attestation-audits-client.js';
import { VerificationRegistryClient } from './verification-registry-client.js';
import { VerificationRewardsClient } from './verification-rewards-client.js';

export interface VerificationV2SuiteConfig extends Omit<VerificationContractClientConfig, 'contractAddress'> {
  addresses: VerificationV2Addresses;
}

/** Thrown when the configured V2 addresses are not one deployment: every later read would be about another. */
export class VerificationV2WiringError extends Error {
  constructor(readonly mismatches: string[]) {
    super(`V2 verification contracts are not wired together: ${mismatches.join('; ')}`);
    this.name = 'VerificationV2WiringError';
  }
}

/**
 * Every V2 verification client on one provider, and the one place that knows how they connect.
 * `assertWiring()` checks, once, that the configured addresses are one deployment.
 */
export class VerificationV2Suite {
  readonly addresses: VerificationV2Addresses;
  readonly roster: AuditorRosterClient;
  readonly registry: VerificationRegistryClient;
  readonly rewards: VerificationRewardsClient;
  readonly kbf: KbfAuditsV2Client;
  /** TEE attestation audits; null on a deployment without the module (M006). */
  readonly tee: TeeAttestationAuditsClient | null;
  private readonly _shared: Omit<VerificationContractClientConfig, 'contractAddress'>;
  private _wired: Promise<void> | null = null;

  constructor(config: VerificationV2SuiteConfig) {
    const { addresses, ...shared } = config;
    this._shared = shared;
    this.addresses = Object.fromEntries([
      ...VERIFICATION_V2_ADDRESS_KEYS.map((key) => {
        const address = addresses[key];
        if (!address) throw new Error(`V2 verification address ${key} is missing`);
        return [key, getAddress(address)];
      }),
      ...VERIFICATION_V2_MODULE_KEYS.flatMap((key) => {
        const address = addresses[key];
        return address ? [[key, getAddress(address)]] : [];
      }),
    ]) as VerificationV2Addresses;
    this.roster = new AuditorRosterClient({ ...shared, contractAddress: this.addresses.auditorRoster });
    this.registry = new VerificationRegistryClient({ ...shared, contractAddress: this.addresses.verificationRegistry }).withProvider(this.provider);
    this.rewards = new VerificationRewardsClient({ ...shared, contractAddress: this.addresses.verificationRewards }).withProvider(this.provider);
    this.kbf = new KbfAuditsV2Client({ ...shared, contractAddress: this.addresses.kbfAuditsV2 }).withProvider(this.provider);
    const { teeAttestationAudits } = this.addresses;
    this.tee = teeAttestationAudits
      ? new TeeAttestationAuditsClient({ ...shared, contractAddress: teeAttestationAudits }).withProvider(this.provider)
      : null;
  }

  get provider(): AbstractProvider {
    return this.roster.provider;
  }

  /** The first block at or above `floor` whose timestamp is at or after `timestamp`; null when the head is earlier. */
  firstBlockAtOrAfter(timestamp: bigint, floor = 0): Promise<bigint | null> {
    return this.registry.firstBlockAtOrAfter(timestamp, floor);
  }

  /** The owner of an agent in the identity registry KBF V2 resolves owners with. */
  async agentOwner(agentId: number | bigint): Promise<string> {
    const [owner] = await this.agentOwners([agentId]);
    if (owner instanceof Error) throw owner;
    return owner!;
  }

  /**
   * The owners of several agents, with the identity registry read once: each entry is the owner's address, or the
   * error its read failed with (an unknown agent reverts), in the order of `agentIds`.
   */
  async agentOwners(agentIds: readonly (number | bigint)[]): Promise<Array<string | Error>> {
    if (agentIds.length === 0) return [];
    const identity = new IdentityClient({ ...this._shared, contractAddress: await this.kbf.identityRegistry() }).withProvider(this.provider);
    return Promise.all(agentIds.map(async (agentId) => {
      try {
        return getAddress(await identity.getAgentWallet(Number(agentId)));
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      }
    }));
  }

  /**
   * Checks that the four contracts are one deployment: all on one emissions gate, the KBF module naming this
   * roster, registry and rewards contract, sitting in a registry slot and listed on the rewards contract, and
   * the rewards contract on this registry. A configured TEE module must sit in a slot of the same registry and
   * share the gate, the roster and KBF's identity registry. Read once; a failure is not cached.
   */
  assertWiring(): Promise<void> {
    if (!this._wired) {
      const wired = this._assertWiring();
      this._wired = wired;
      wired.catch(() => { if (this._wired === wired) this._wired = null; });
    }
    return this._wired;
  }

  private async _assertWiring(): Promise<void> {
    const { auditorRoster, verificationRegistry, verificationRewards, kbfAuditsV2, teeAttestationAudits } = this.addresses;
    const [gate, kbfIdentity] = await Promise.all([this.registry.emissionsGate(), this.kbf.identityRegistry()]);
    const links: Array<[label: string, actual: Promise<string>, expected: string]> = [
      ['roster.emissionsGate()', this.roster.emissionsGate(), gate],
      ['rewards.emissionsGate()', this.rewards.emissionsGate(), gate],
      ['kbf.emissionsGate()', this.kbf.emissionsGate(), gate],
      ['rewards.verificationRegistry()', this.rewards.verificationRegistry(), verificationRegistry],
      ['kbf.auditorRegistry()', this.kbf.auditorRegistry(), auditorRoster],
      ['kbf.verificationRegistry()', this.kbf.verificationRegistry(), verificationRegistry],
      ['kbf.rewards()', this.kbf.rewards(), verificationRewards],
    ];
    if (this.tee) {
      links.push(
        ['tee.emissionsGate()', this.tee.emissionsGate(), gate],
        ['tee.auditorRegistry()', this.tee.auditorRegistry(), auditorRoster],
        ['tee.verificationRegistry()', this.tee.verificationRegistry(), verificationRegistry],
        ['tee.identityRegistry()', this.tee.identityRegistry(), kbfIdentity],
      );
    }
    const [values, slotPlusOne, teeSlotPlusOne, rewardsConfig] = await Promise.all([
      Promise.all(links.map(([, actual]) => actual)),
      this.registry.moduleSlotPlusOne(kbfAuditsV2),
      teeAttestationAudits ? this.registry.moduleSlotPlusOne(teeAttestationAudits) : null,
      this.rewards.auditConfig(kbfAuditsV2),
    ]);
    const mismatches = links.flatMap(([label, , expected], index) => {
      const value = values[index]!;
      return value.toLowerCase() === expected.toLowerCase() ? [] : [`${label} is ${value}, expected ${expected}`];
    });
    if (slotPlusOne === 0) mismatches.push('kbfAuditsV2 is in no verification registry slot');
    if (teeSlotPlusOne === 0) mismatches.push('teeAttestationAudits is in no verification registry slot');
    if (!rewardsConfig.listed) mismatches.push('kbfAuditsV2 is not listed on the rewards contract');
    if (mismatches.length > 0) throw new VerificationV2WiringError(mismatches);
  }
}
