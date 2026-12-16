import { Contract, getAddress } from 'ethers';
import { AuditorRegistryClient } from './auditor-registry-client.js';
import { BillingAuditsClient } from './billing-audits-client.js';
import { CaptiveBaseAuditsClient } from './captive-base-audits-client.js';
import type { VerificationContractClientConfig } from './contract-client.js';
import { EpochBoundariesClient } from './epoch-boundaries-client.js';
import { KbfAuditsV2Client } from './kbf-audits-v2-client.js';
import { TeeAttestationAuditsClient } from './tee-attestation-audits-client.js';
import { VerificationPointsPolicyV2Client, VerificationRegistryClient } from './verification-registry-client.js';
import { REWARDS_AUDIT_MODE, VerificationRewardsClient } from './verification-rewards-client.js';

/** The nine V2 verification contracts of one deployment (M005). */
export interface VerificationV2Addresses {
  auditorRegistry: string;
  verificationRegistry: string;
  verificationRewards: string;
  epochBoundaries: string;
  kbfAuditsV2: string;
  billingAudits: string;
  captiveBaseAudits: string;
  teeAttestationAudits: string;
  verificationPointsPolicyV2: string;
}

export const VERIFICATION_V2_CONTRACT_KEYS: readonly (keyof VerificationV2Addresses)[] = [
  'auditorRegistry', 'verificationRegistry', 'verificationRewards', 'epochBoundaries', 'kbfAuditsV2',
  'billingAudits', 'captiveBaseAudits', 'teeAttestationAudits', 'verificationPointsPolicyV2',
];

export interface VerificationV2SuiteConfig extends Omit<VerificationContractClientConfig, 'contractAddress'> {
  addresses: VerificationV2Addresses;
}

const IDENTITY_ABI = ['function ownerOf(uint256 agentId) view returns (address)'] as const;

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
  readonly boundaries: EpochBoundariesClient;
  readonly kbf: KbfAuditsV2Client;
  readonly billing: BillingAuditsClient;
  readonly captive: CaptiveBaseAuditsClient;
  readonly tee: TeeAttestationAuditsClient;
  readonly policy: VerificationPointsPolicyV2Client;
  private _wired: Promise<void> | null = null;

  constructor(config: VerificationV2SuiteConfig) {
    const { addresses, ...shared } = config;
    this.addresses = Object.fromEntries(
      VERIFICATION_V2_CONTRACT_KEYS.map((key) => {
        const address = addresses[key];
        if (!address) throw new Error(`V2 verification address ${key} is missing`);
        return [key, getAddress(address)];
      }),
    ) as unknown as VerificationV2Addresses;
    const at = (contractAddress: string): VerificationContractClientConfig => ({ ...shared, contractAddress });
    this.auditorRegistry = new AuditorRegistryClient(at(this.addresses.auditorRegistry));
    const provider = this.auditorRegistry.provider;
    this.registry = new VerificationRegistryClient(at(this.addresses.verificationRegistry)).withProvider(provider);
    this.rewards = new VerificationRewardsClient(at(this.addresses.verificationRewards)).withProvider(provider);
    this.boundaries = new EpochBoundariesClient(at(this.addresses.epochBoundaries)).withProvider(provider);
    this.kbf = new KbfAuditsV2Client(at(this.addresses.kbfAuditsV2)).withProvider(provider);
    this.billing = new BillingAuditsClient(at(this.addresses.billingAudits)).withProvider(provider);
    this.captive = new CaptiveBaseAuditsClient(at(this.addresses.captiveBaseAudits)).withProvider(provider);
    this.tee = new TeeAttestationAuditsClient(at(this.addresses.teeAttestationAudits)).withProvider(provider);
    this.policy = new VerificationPointsPolicyV2Client(at(this.addresses.verificationPointsPolicyV2)).withProvider(provider);
  }

  get provider() {
    return this.auditorRegistry.provider;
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
    const identity = new Contract(await this.kbf.identityRegistry(), IDENTITY_ABI, this.provider);
    const ownerOf = identity.getFunction('ownerOf');
    return Promise.all(agentIds.map(async (agentId) => {
      try {
        return getAddress(String(await ownerOf(BigInt(agentId))));
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      }
    }));
  }

  /**
   * Checks that the nine contracts are one deployment: each module names this auditor registry,
   * verification registry (and rewards, for the paid ones), sits in a registry slot, the paid modules
   * are listed as PRO_RATA audits on the rewards contract, the points policy reads this registry, and
   * every contract answers the same emissions gate. Read once; a failure is not cached.
   */
  assertWiring(): Promise<void> {
    this._wired ??= this._assertWiring();
    this._wired.catch(() => { this._wired = null; });
    return this._wired;
  }

  private async _assertWiring(): Promise<void> {
    const a = this.addresses;
    const expect = async (label: string, actual: Promise<string>, expected: string, mismatches: string[]) => {
      const value = await actual;
      if (value.toLowerCase() !== expected.toLowerCase()) mismatches.push(`${label} is ${value}, expected ${expected}`);
    };
    const mismatches: string[] = [];
    const gate = await this.registry.emissionsGate();
    await Promise.all([
      expect('auditorRegistry.emissionsGate()', this.auditorRegistry.emissionsGate(), gate, mismatches),
      expect('rewards.emissionsGate()', this.rewards.emissionsGate(), gate, mismatches),
      expect('epochBoundaries.emissionsGate()', this.boundaries.emissionsGate(), gate, mismatches),
      expect('policyV2.verificationRegistry()', this.policy.verificationRegistry(), a.verificationRegistry, mismatches),
      ...([['kbf', this.kbf], ['billing', this.billing], ['captive', this.captive], ['tee', this.tee]] as const).flatMap(([name, module]) => [
        expect(`${name}.emissionsGate()`, module.emissionsGate(), gate, mismatches),
        expect(`${name}.auditorRegistry()`, module.auditorRegistry(), a.auditorRegistry, mismatches),
        expect(`${name}.verificationRegistry()`, module.verificationRegistry(), a.verificationRegistry, mismatches),
      ]),
      expect('kbf.rewards()', this.kbf.rewards(), a.verificationRewards, mismatches),
      expect('billing.rewards()', this.billing.rewards(), a.verificationRewards, mismatches),
    ]);
    // The modules that name agents read one identity registry (the self-audit filter reads KBF's), and the ones that
    // read seller stakes one seller pools contract.
    const [identity, billingIdentity, teeIdentity, pools, billingPools, captivePools] = await Promise.all([
      this.kbf.identityRegistry(), this.billing.identityRegistry(), this.tee.identityRegistry(),
      this.kbf.sellerPools(), this.billing.sellerPools(), this.captive.sellerPools(),
    ]);
    if (billingIdentity.toLowerCase() !== identity.toLowerCase()) mismatches.push(`billing.identityRegistry() is ${billingIdentity}, expected ${identity} (kbf's)`);
    if (teeIdentity.toLowerCase() !== identity.toLowerCase()) mismatches.push(`tee.identityRegistry() is ${teeIdentity}, expected ${identity} (kbf's)`);
    if (billingPools.toLowerCase() !== pools.toLowerCase()) mismatches.push(`billing.sellerPools() is ${billingPools}, expected ${pools} (kbf's)`);
    if (captivePools.toLowerCase() !== pools.toLowerCase()) mismatches.push(`captive.sellerPools() is ${captivePools}, expected ${pools} (kbf's)`);
    const slots = await Promise.all([a.kbfAuditsV2, a.billingAudits, a.captiveBaseAudits, a.teeAttestationAudits].map((module) => this.registry.slotOf(module)));
    ['kbfAuditsV2', 'billingAudits', 'captiveBaseAudits', 'teeAttestationAudits'].forEach((name, index) => {
      if (slots[index] === null) mismatches.push(`${name} is in no verification registry slot`);
    });
    const [kbfConfig, billingConfig] = await Promise.all([
      this.rewards.auditConfig(a.kbfAuditsV2),
      this.rewards.auditConfig(a.billingAudits),
    ]);
    for (const [name, config] of [['kbfAuditsV2', kbfConfig], ['billingAudits', billingConfig]] as const) {
      if (!config.listed) mismatches.push(`${name} is not listed on the rewards contract`);
      else if (config.mode !== REWARDS_AUDIT_MODE.PRO_RATA) {
        mismatches.push(`${name} has rewards mode ${config.mode}, expected PRO_RATA (${REWARDS_AUDIT_MODE.PRO_RATA})`);
      }
    }
    if (mismatches.length > 0) throw new VerificationV2WiringError(mismatches);
  }
}
