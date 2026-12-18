import { getAddress, isError, type AbstractProvider } from 'ethers';
import { VERIFICATION_V2_ADDRESS_KEYS, VERIFICATION_V2_MODULE_KEYS, type VerificationV2Addresses } from '../../chain-config.js';
import { IdentityClient } from '../identity-client.js';
import { AUDITOR_ROLE, AuditorRegistryClient } from './auditor-registry-client.js';
import { BillingAuditsClient } from './billing-audits-client.js';
import type { VerificationContractClientConfig } from './contract-client.js';
import { EpochBoundariesClient } from './epoch-boundaries-client.js';
import { KbfAuditsV2Client } from './kbf-audits-v2-client.js';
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

/** A view's answer; null when the contract at that address has no such view. Any other failure is thrown. */
async function answerOf<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (isError(error, 'CALL_EXCEPTION') || isError(error, 'BAD_DATA')) return null;
    throw error;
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
  /** Epoch boundaries; null on a deployment without them (M007). */
  readonly boundaries: EpochBoundariesClient | null;
  /** Billing audits; null on a deployment without the module (M007). */
  readonly billing: BillingAuditsClient | null;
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
    const { epochBoundaries, billingAudits } = this.addresses;
    this.boundaries = epochBoundaries
      ? new EpochBoundariesClient({ ...shared, contractAddress: epochBoundaries }).withProvider(this.provider)
      : null;
    this.billing = billingAudits
      ? new BillingAuditsClient({ ...shared, contractAddress: billingAudits }).withProvider(this.provider)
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
   * auditor registry, verification registry and rewards contract, and sitting in a registry slot. Configured epoch
   * boundaries must be on the same gate, and a configured billing module must meet what KBF does and share KBF's seller
   * pools and identity registry. KBF and billing hold the same links, so each module is first asked what only it
   * answers: addresses given for one another are refused. Whether the rewards contract still allows a module is not
   * checked: the owner may stop it, and what it granted stays claimable.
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

  /** Checks that KBF, billing and the boundaries are each the contract they are configured as. */
  private async _assertModuleIdentities(): Promise<void> {
    const [kbfRole, billingRole, blockhashStore] = await Promise.all([
      answerOf(this.kbf.requiredRole()),
      this.billing ? answerOf(this.billing.requiredRole()) : AUDITOR_ROLE.BILLING,
      this.boundaries ? answerOf(this.boundaries.blockhashStore()) : '',
    ]);
    const mismatches: string[] = [];
    if (kbfRole !== AUDITOR_ROLE.KBF) mismatches.push(`kbf.requiredRole() is ${kbfRole}, expected ${AUDITOR_ROLE.KBF}`);
    if (billingRole !== AUDITOR_ROLE.BILLING) mismatches.push(`billing.requiredRole() is ${billingRole}, expected ${AUDITOR_ROLE.BILLING}`);
    if (blockhashStore === null) mismatches.push('boundaries.blockhashStore() has no answer, so epochBoundaries names another contract');
    if (mismatches.length > 0) throw new VerificationV2WiringError(mismatches);
  }

  private async _assertWiring(): Promise<void> {
    const { auditorRegistry, verificationRegistry, verificationRewards, kbfAuditsV2, billingAudits } = this.addresses;
    await this._assertModuleIdentities();
    // Read before the links below start: a failed read among those must not go unhandled while these are pending.
    const [gate, sellerPools, identityRegistry] = await Promise.all([
      this.registry.emissionsGate(),
      this.billing ? this.kbf.sellerPools() : '',
      this.billing ? this.kbf.identityRegistry() : '',
    ]);
    const links: Array<[label: string, actual: Promise<string>, expected: string]> = [
      ['auditorRegistry.emissionsGate()', this.auditorRegistry.emissionsGate(), gate],
      ['rewards.emissionsGate()', this.rewards.emissionsGate(), gate],
      ['kbf.emissionsGate()', this.kbf.emissionsGate(), gate],
      ['kbf.auditorRegistry()', this.kbf.auditorRegistry(), auditorRegistry],
      ['kbf.verificationRegistry()', this.kbf.verificationRegistry(), verificationRegistry],
      ['kbf.rewards()', this.kbf.rewards(), verificationRewards],
    ];
    if (this.boundaries) links.push(['boundaries.emissionsGate()', this.boundaries.emissionsGate(), gate]);
    if (this.billing) {
      links.push(
        ['billing.emissionsGate()', this.billing.emissionsGate(), gate],
        ['billing.auditorRegistry()', this.billing.auditorRegistry(), auditorRegistry],
        ['billing.verificationRegistry()', this.billing.verificationRegistry(), verificationRegistry],
        ['billing.rewards()', this.billing.rewards(), verificationRewards],
        ['billing.sellerPools()', this.billing.sellerPools(), sellerPools],
        ['billing.identityRegistry()', this.billing.identityRegistry(), identityRegistry],
      );
    }
    const modules: Array<[key: string, address: string]> = [['kbfAuditsV2', kbfAuditsV2]];
    if (billingAudits) modules.push(['billingAudits', billingAudits]);
    const [values, placements] = await Promise.all([
      Promise.all(links.map(([, actual]) => actual)),
      Promise.all(modules.map(async ([key, address]) => ({ key, slotPlusOne: await this.registry.moduleSlotPlusOne(address) }))),
    ]);
    const mismatches = links.flatMap(([label, , expected], index) => {
      const value = values[index]!;
      return value.toLowerCase() === expected.toLowerCase() ? [] : [`${label} is ${value}, expected ${expected}`];
    });
    for (const { key, slotPlusOne } of placements) {
      if (slotPlusOne === 0) mismatches.push(`${key} is in no verification registry slot`);
    }
    if (mismatches.length > 0) throw new VerificationV2WiringError(mismatches);
  }
}
