import { getAddress, type AbstractProvider } from 'ethers';
import { VERIFICATION_V2_ADDRESS_KEYS, VERIFICATION_V2_MODULE_KEYS, type VerificationV2Addresses } from '../../chain-config.js';
import { IdentityClient } from '../identity-client.js';
import { AuditorRegistryClient } from './auditor-registry-client.js';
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
  readonly auditorRegistry: AuditorRegistryClient;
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
    this.auditorRegistry = new AuditorRegistryClient({ ...shared, contractAddress: this.addresses.auditorRegistry });
    this.registry = new VerificationRegistryClient({ ...shared, contractAddress: this.addresses.verificationRegistry }).withProvider(this.provider);
    this.rewards = new VerificationRewardsClient({ ...shared, contractAddress: this.addresses.verificationRewards }).withProvider(this.provider);
    this.kbf = new KbfAuditsV2Client({ ...shared, contractAddress: this.addresses.kbfAuditsV2 }).withProvider(this.provider);
    const { teeAttestationAudits } = this.addresses;
    this.tee = teeAttestationAudits
      ? new TeeAttestationAuditsClient({ ...shared, contractAddress: teeAttestationAudits }).withProvider(this.provider)
      : null;
  }

  get provider(): AbstractProvider {
    return this.auditorRegistry.provider;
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
   * auditor registry and rewards contract, and sitting in a registry slot. Whether the rewards
   * contract still allows KBF is not checked: the owner may stop it, and what it granted stays claimable. Nor is a
   * configured TEE module (`assertTeeWiring`): the owner may detach or replace it, and the other four keep working.
   * Read once; a failure is not cached.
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
    const { auditorRegistry, verificationRewards, kbfAuditsV2 } = this.addresses;
    const gate = await this.registry.emissionsGate();
    await this._assertLinks([
      ['auditorRegistry.emissionsGate()', this.auditorRegistry.emissionsGate(), gate],
      ['rewards.emissionsGate()', this.rewards.emissionsGate(), gate],
      ['kbf.emissionsGate()', this.kbf.emissionsGate(), gate],
      ['kbf.auditorRegistry()', this.kbf.auditorRegistry(), auditorRegistry],
      ['kbf.rewards()', this.kbf.rewards(), verificationRewards],
    ], 'kbfAuditsV2', kbfAuditsV2);
  }

  /**
   * `assertWiring()`, and that the TEE module sits in a slot of the same verification registry and shares the gate, the
   * auditor registry and KBF's identity registry. For the commands that use the module; not cached.
   */
  async assertTeeWiring(): Promise<void> {
    await this.assertWiring();
    if (!this.tee) throw new VerificationV2WiringError(['teeAttestationAudits is not configured']);
    const [gate, kbfIdentity] = await Promise.all([this.registry.emissionsGate(), this.kbf.identityRegistry()]);
    await this._assertLinks([
      ['tee.emissionsGate()', this.tee.emissionsGate(), gate],
      ['tee.auditorRegistry()', this.tee.auditorRegistry(), this.addresses.auditorRegistry],
      ['tee.identityRegistry()', this.tee.identityRegistry(), kbfIdentity],
    ], 'teeAttestationAudits', this.tee.contractAddress);
  }

  /** Throws unless every link reads its expected address and `module` (named `name`) sits in a registry slot. */
  private async _assertLinks(
    links: Array<[label: string, actual: Promise<string>, expected: string]>, name: string, module: string,
  ): Promise<void> {
    const [values, slotPlusOne] = await Promise.all([
      Promise.all(links.map(([, actual]) => actual)),
      this.registry.moduleSlotPlusOne(module),
    ]);
    const mismatches = links.flatMap(([label, , expected], index) => {
      const value = values[index]!;
      return value.toLowerCase() === expected.toLowerCase() ? [] : [`${label} is ${value}, expected ${expected}`];
    });
    if (slotPlusOne === 0) mismatches.push(`${name} is in no verification registry slot`);
    if (mismatches.length > 0) throw new VerificationV2WiringError(mismatches);
  }
}
