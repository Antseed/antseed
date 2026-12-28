import { getAddress, isError, type AbstractProvider } from 'ethers';
import { VERIFICATION_V2_ADDRESS_KEYS, VERIFICATION_V2_MODULE_KEYS, type VerificationV2Addresses } from '../../chain-config.js';
import { IdentityClient } from '../identity-client.js';
import { AUDITOR_ROLE, AuditorRegistryClient } from './auditor-registry-client.js';
import { BillingAuditsClient } from './billing-audits-client.js';
import type { VerificationContractClientConfig } from './contract-client.js';
import { EpochBoundariesClient } from './epoch-boundaries-client.js';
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
  private _auditorRegistry: AuditorRegistryClient;
  readonly registry: VerificationRegistryClient;
  readonly rewards: VerificationRewardsClient;
  readonly kbf: KbfAuditsV2Client;
  /** Epoch boundaries; null on a deployment without them (M008). */
  readonly boundaries: EpochBoundariesClient | null;
  /** Billing audits; null on a deployment without the module (M008). */
  readonly billing: BillingAuditsClient | null;
  /** TEE attestation audits; null on a deployment without the module (M007). */
  readonly tee: TeeAttestationAuditsClient | null;
  private readonly _shared: Omit<VerificationContractClientConfig, 'contractAddress'>;
  private readonly _wired = new Map<boolean, Promise<void>>();
  private _gate: string | null = null;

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
    this._auditorRegistry = new AuditorRegistryClient({ ...shared, contractAddress: this.addresses.auditorRegistry });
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
    const { teeAttestationAudits } = this.addresses;
    this.tee = teeAttestationAudits
      ? new TeeAttestationAuditsClient({ ...shared, contractAddress: teeAttestationAudits }).withProvider(this.provider)
      : null;
  }

  /**
   * The active auditor registry for this suite. Starts at the configured `addresses.auditorRegistry`,
   * and follows an on-chain `kbf.setAuditorRegistry(newRegistry)` swap on the same emissions gate
   * once `assertWiring()` or `assertRewardsWiring()` runs.
   */
  get auditorRegistry(): AuditorRegistryClient {
    return this._auditorRegistry;
  }

  get provider(): AbstractProvider {
    return this._auditorRegistry.provider;
  }

  /** The first block at or above `floor` whose timestamp is at or after `timestamp`; null when the head is earlier. */
  firstBlockAtOrAfter(timestamp: bigint, floor = 0): Promise<bigint | null> {
    return this.registry.firstBlockAtOrAfter(timestamp, floor);
  }

  /** The owner of an agent in the identity registry KBF V2 resolves owners with. */
  async agentOwner(agentId: number | bigint): Promise<string> {
    const [owner] = await this.agentOwners([agentId]);
    if (owner instanceof Error) throw owner;
    if (owner === undefined) throw new Error(`identity owner read returned no result for agent ${agentId}`);
    return owner;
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
        return getAddress(await identity.getAgentWallet(BigInt(agentId)));
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      }
    }));
  }

  /**
   * Checks that the four contracts are one deployment: all on one emissions gate, KBF naming this
   * rewards contract, KBF sitting in a registry slot, and KBF's live auditor registry sharing that
   * gate (if KBF swapped to a new auditor registry on the same gate, `suite.auditorRegistry` follows
   * it automatically). Whether the rewards contract still allows KBF is not checked: the owner may
   * stop it, and what it granted stays claimable. Immutable checks are read once; a failure is not
   * cached. Call `refreshAuditorRegistry()` before long-lived authorization checks or submissions to
   * pick up a live `kbf.setAuditorRegistry(...)` swap.
   *
   * Configured epoch boundaries must be on the same gate, and an attached billing module (`billingAttached`) must name
   * the same auditor registry, rewards and identity registry as KBF. Other seller pools are no mismatch: the owner moves
   * each module on its own. A billing module in no registry slot is not checked at all: the owner may take it out, and KBF
   * goes on without it, also when KBF's links move on afterwards. KBF and billing hold the same links, so
   * each module is first asked what only it answers: addresses given for one another are refused.
   *
   * A configured TEE module is not checked here (`assertTeeWiring`): the owner may detach or replace it, and the
   * others keep working.
   */
  assertWiring(): Promise<void> {
    return this._wire(true);
  }

  /**
   * Lighter wiring check for reward viewing and claiming: validates that the rewards contract,
   * registry, and auditor registry share one emissions gate without requiring KBF to still occupy
   * a live verification registry slot (earned rewards remain claimable after a module is detached
   * or replaced).
   */
  assertRewardsWiring(): Promise<void> {
    return this._wire(false);
  }

  /**
   * For the commands that use the TEE module: that it sits in a slot of this verification registry and shares the
   * emissions gate, the live auditor registry (a swap has to reach both modules) and KBF's identity registry. Whether
   * KBF still holds its slot does not matter to it. Not cached.
   */
  async assertTeeWiring(): Promise<void> {
    if (!this.tee) throw new VerificationV2WiringError(['teeAttestationAudits is not configured']);
    await this.assertRewardsWiring();
    await this.refreshAuditorRegistry();
    const [gate, identity, teeGate, teeAuditorRegistry, teeIdentity, slotPlusOne] = await Promise.all([
      this.registry.emissionsGate(), this.kbf.identityRegistry(),
      this.tee.emissionsGate(), this.tee.auditorRegistry(), this.tee.identityRegistry(),
      this.registry.moduleSlotPlusOne(this.tee.contractAddress),
    ]);
    const mismatches = ([
      ['emissionsGate', teeGate, gate],
      ['auditorRegistry', teeAuditorRegistry, this._auditorRegistry.contractAddress],
      ['identityRegistry', teeIdentity, identity],
    ] as const).flatMap(([name, actual, expected]) => (
      actual.toLowerCase() === expected.toLowerCase() ? [] : [`tee.${name}() is ${actual}, expected ${expected}`]
    ));
    if (slotPlusOne === 0) mismatches.push('teeAttestationAudits is in no verification registry slot');
    if (mismatches.length > 0) throw new VerificationV2WiringError(mismatches);
  }

  /**
   * Re-reads `kbf.auditorRegistry()` and adopts it whenever it differs from the currently adopted
   * `suite.auditorRegistry` (including swapping back to the configured address) and shares the
   * deployment's emissions gate. Throws `VerificationV2WiringError` when `strict` is true (default)
   * and KBF points to a registry on another emissions gate.
   */
  async refreshAuditorRegistry(options?: { strict?: boolean }): Promise<AuditorRegistryClient> {
    const strict = options?.strict ?? true;
    const gate = this._gate ?? await this.registry.emissionsGate();
    this._gate = gate;
    let liveAuditorRegistry: string | null = null;
    if (strict) {
      liveAuditorRegistry = await this.kbf.auditorRegistry();
    } else {
      try { liveAuditorRegistry = await this.kbf.auditorRegistry(); } catch { liveAuditorRegistry = null; }
    }
    if (!await this._acceptLiveAuditorRegistry(liveAuditorRegistry, gate) && strict) {
      throw new VerificationV2WiringError([
        `kbf.auditorRegistry() is ${liveAuditorRegistry}, expected a registry on emissions gate ${gate}`,
      ]);
    }
    return this._auditorRegistry;
  }

  /** Whether the billing module is configured and in a verification registry slot now; its verdicts have no effect without one. */
  async billingAttached(): Promise<boolean> {
    const { billingAudits } = this.addresses;
    return billingAudits !== undefined && await this.registry.moduleSlotPlusOne(billingAudits) !== 0;
  }

  /** Checks that KBF, the boundaries and an attached billing module are each the contract they are configured as. */
  private async _assertModuleIdentities(billingAttached: boolean): Promise<void> {
    const [kbfRole, billingRole, blockhashStore] = await Promise.all([
      answerOf(this.kbf.requiredRole()),
      this.billing && billingAttached ? answerOf(this.billing.requiredRole()) : AUDITOR_ROLE.BILLING,
      this.boundaries ? answerOf(this.boundaries.blockhashStore()) : '',
    ]);
    const mismatches: string[] = [];
    if (kbfRole !== AUDITOR_ROLE.KBF) mismatches.push(`kbf.requiredRole() is ${kbfRole}, expected ${AUDITOR_ROLE.KBF}`);
    if (billingRole !== AUDITOR_ROLE.BILLING) mismatches.push(`billing.requiredRole() is ${billingRole}, expected ${AUDITOR_ROLE.BILLING}`);
    if (blockhashStore === null) mismatches.push('boundaries.blockhashStore() has no answer, so epochBoundaries names another contract');
    if (mismatches.length > 0) throw new VerificationV2WiringError(mismatches);
  }

  /** The links of the optional modules: both on `gate`, and an attached billing module on the auditor registry, rewards and identity registry KBF uses. */
  private async _moduleMismatches(gate: string, billingAttached: boolean): Promise<string[]> {
    const { boundaries, billing, kbf } = this;
    const links: Array<Promise<[label: string, actual: string, expected: string]>> = [];
    const link = (label: string, actual: Promise<string>, expected: string | Promise<string>): void => {
      links.push(Promise.all([label, actual, expected]));
    };
    if (boundaries) link('boundaries.emissionsGate()', boundaries.emissionsGate(), gate);
    if (billing && billingAttached) {
      link('billing.emissionsGate()', billing.emissionsGate(), gate);
      link('billing.auditorRegistry()', billing.auditorRegistry(), this._auditorRegistry.contractAddress);
      link('billing.rewards()', billing.rewards(), this.addresses.verificationRewards);
      link('billing.identityRegistry()', billing.identityRegistry(), kbf.identityRegistry());
    }
    return (await Promise.all(links)).flatMap(([label, actual, expected]) => (
      actual.toLowerCase() === expected.toLowerCase() ? [] : [`${label} is ${actual}, expected ${expected}`]
    ));
  }

  private _wire(requireLiveKbf: boolean): Promise<void> {
    let wired = this._wired.get(requireLiveKbf);
    if (!wired) {
      wired = this._assertWiring(requireLiveKbf);
      this._wired.set(requireLiveKbf, wired);
      wired.catch(() => { if (this._wired.get(requireLiveKbf) === wired) this._wired.delete(requireLiveKbf); });
    }
    return wired;
  }

  private async _assertWiring(requireLiveKbf: boolean): Promise<void> {
    const { auditorRegistry, verificationRewards, kbfAuditsV2 } = this.addresses;
    const billingAttached = requireLiveKbf && await this.billingAttached();
    if (requireLiveKbf) await this._assertModuleIdentities(billingAttached);
    const gate = await this.registry.emissionsGate();
    const mismatches: string[] = [];
    const [auditorGate, rewardsGate] = await Promise.all([
      this._auditorRegistry.emissionsGate(),
      this.rewards.emissionsGate(),
    ]);
    if (auditorGate.toLowerCase() !== gate.toLowerCase()) {
      mismatches.push(`auditorRegistry.emissionsGate() is ${auditorGate}, expected ${gate}`);
    }
    if (rewardsGate.toLowerCase() !== gate.toLowerCase()) {
      mismatches.push(`rewards.emissionsGate() is ${rewardsGate}, expected ${gate}`);
    }
    if (requireLiveKbf) {
      const [kbfGate, liveAuditorRegistry, kbfRewards, slotPlusOne] = await Promise.all([
        this.kbf.emissionsGate(),
        this.kbf.auditorRegistry(),
        this.kbf.rewards(),
        this.registry.moduleSlotPlusOne(kbfAuditsV2),
      ]);
      if (kbfGate.toLowerCase() !== gate.toLowerCase()) {
        mismatches.push(`kbf.emissionsGate() is ${kbfGate}, expected ${gate}`);
      }
      if (kbfRewards.toLowerCase() !== verificationRewards.toLowerCase()) {
        mismatches.push(`kbf.rewards() is ${kbfRewards}, expected ${verificationRewards}`);
      }
      if (slotPlusOne === 0) mismatches.push('kbfAuditsV2 is in no verification registry slot');
      // KBF supports `setAuditorRegistry(newRegistry)` on the same epoch clock; follow it if valid.
      if (!await this._acceptLiveAuditorRegistry(liveAuditorRegistry, gate)) {
        mismatches.push(`kbf.auditorRegistry() is ${liveAuditorRegistry}, expected ${auditorRegistry}`);
      }
      mismatches.push(...await this._moduleMismatches(gate, billingAttached));
    } else {
      // Rewards-only wiring still follows a valid `kbf.setAuditorRegistry(newRegistry)` swap on the
      // same emissions gate so default payout resolution finds credits earned after a registry swap,
      // without requiring KBF to remain in a live slot or blocking explicit `--recipient` claims.
      let liveAuditorRegistry: string | null = null;
      try { liveAuditorRegistry = await this.kbf.auditorRegistry(); } catch { liveAuditorRegistry = null; }
      await this._acceptLiveAuditorRegistry(liveAuditorRegistry, gate);
    }
    if (mismatches.length > 0) throw new VerificationV2WiringError(mismatches);
    this._gate = gate;
  }

  private async _acceptLiveAuditorRegistry(address: string | null, gate: string): Promise<boolean> {
    if (!address || address.toLowerCase() === this._auditorRegistry.contractAddress.toLowerCase()) return true;
    return this._tryAdoptAuditorRegistry(address, gate);
  }

  private async _tryAdoptAuditorRegistry(address: string, gate: string): Promise<boolean> {
    let checksummed: string;
    try { checksummed = getAddress(address); } catch { return false; }
    const swapped = new AuditorRegistryClient({ ...this._shared, contractAddress: checksummed }).withProvider(this.provider);
    let swappedGate: string | null = null;
    try { swappedGate = await swapped.emissionsGate(); } catch { swappedGate = null; }
    if (!swappedGate || swappedGate.toLowerCase() !== gate.toLowerCase()) return false;
    this._auditorRegistry = swapped;
    return true;
  }
}
