import { describe, expect, it, vi } from 'vitest';
import { EventLog, Interface, Wallet, getAddress, makeError, recoverAddress, type AbstractSigner, type TransactionReceipt, type TransactionRequest, type TransactionResponse } from 'ethers';
import type { VerificationV2Addresses } from '../src/payments/chain-config.js';
import {
  AUDITOR_ROLE,
  AUDITOR_REGISTRY_ABI,
  AuditorRegistryClient,
  BILLING_AUDITS_ABI,
  BILLING_CHECK,
  BILLING_VERDICT,
  BillingAuditsClient,
  EPOCH_BOUNDARIES_ABI,
  EpochBoundariesClient,
  KBF_AUDITS_V2_ABI,
  KBF_V2_CHECK,
  KbfAuditsV2Client,
  TEE_ATTESTATION_AUDITS_ABI,
  TEE_LEVEL,
  TeeAttestationAuditsClient,
  VERIFICATION_REGISTRY_ABI,
  VERIFICATION_REWARDS_ABI,
  VERIFICATION_REWARDS_OFF,
  RESULTS_PER_AUDIT_TRANSACTION,
  VerificationContractClient,
  VerificationRegistryClient,
  VerificationV2Suite,
  VerificationV2WiringError,
  VERIFIER_VERDICT,
  billingCheckLabel,
  billingCheckMode,
  billingFlag,
  hashBillingAudit,
  hashModelAudit,
  hashTeeAudit,
  kbfV2CheckFlag,
  modelHash,
  serviceHash,
  signBillingAudit,
  signModelAudit,
  signTeeAudit,
  signedAuditBatches,
  sortServiceResults,
  validateAuditorProfile,
} from '../src/payments/evm/verification/index.js';

const address = (byte: string) => getAddress('0x' + byte.repeat(20));
const hash = (byte: string) => '0x' + byte.repeat(32);
const ADDRESSES: VerificationV2Addresses = {
  auditorRegistry: address('a1'),
  verificationRegistry: address('a2'),
  verificationRewards: address('a3'),
  kbfAuditsV2: address('a4'),
};
const MODULES = { epochBoundaries: address('a5'), billingAudits: address('a6') };
const ALL_ADDRESSES = { ...ADDRESSES, ...MODULES };
const TEE = address('a7');
const WITH_TEE: VerificationV2Addresses = { ...ADDRESSES, teeAttestationAudits: TEE };
const GATE = address('b1');
const IDENTITY = address('b2');
const POOLS = address('b3');
const OTHER = address('ee');
const RPC = { rpcUrl: 'http://127.0.0.1:1', evmChainId: 31337 };
const IFACES = {
  auditorRegistry: new Interface(AUDITOR_REGISTRY_ABI),
  verificationRegistry: new Interface(VERIFICATION_REGISTRY_ABI),
  verificationRewards: new Interface(VERIFICATION_REWARDS_ABI),
  kbfAuditsV2: new Interface(KBF_AUDITS_V2_ABI),
  epochBoundaries: new Interface(EPOCH_BOUNDARIES_ABI),
  billingAudits: new Interface(BILLING_AUDITS_ABI),
  teeAttestationAudits: new Interface(TEE_ATTESTATION_AUDITS_ABI),
};
/** The answer of each view, or a function of its arguments. */
type Answers = { [K in keyof typeof IFACES]: Record<string, unknown[] | ((...args: unknown[]) => unknown[])> };

/** One deployment, wired with the core contracts only. */
const wired = (): Answers => ({
  auditorRegistry: { emissionsGate: [GATE] },
  verificationRegistry: { emissionsGate: [GATE], moduleSlotPlusOne: [1] },
  verificationRewards: { emissionsGate: [GATE] },
  kbfAuditsV2: {
    emissionsGate: [GATE],
    auditorRegistry: [ADDRESSES.auditorRegistry],
    rewards: [ADDRESSES.verificationRewards],
    identityRegistry: [IDENTITY],
    sellerPools: [POOLS],
    requiredRole: [AUDITOR_ROLE.KBF],
  },
  // Read only by a suite that names the modules.
  epochBoundaries: { emissionsGate: [GATE], blockhashStore: [OTHER] },
  billingAudits: {
    emissionsGate: [GATE],
    auditorRegistry: [ADDRESSES.auditorRegistry],
    rewards: [ADDRESSES.verificationRewards],
    sellerPools: [POOLS],
    identityRegistry: [IDENTITY],
    requiredRole: [AUDITOR_ROLE.BILLING],
  },
  teeAttestationAudits: {},
});

/** The same deployment with the TEE module in slot 1. */
const wiredWithTee = (): Answers => {
  const answers = wired();
  answers.verificationRegistry.moduleSlotPlusOne = (module) => [module === TEE ? 2 : 1];
  answers.teeAttestationAudits = {
    emissionsGate: [GATE],
    auditorRegistry: [ADDRESSES.auditorRegistry],
    identityRegistry: [IDENTITY],
  };
  return answers;
};

/** A suite whose `eth_call`s are ABI-encoded from `answers`; any other call fails. */
function stubbedSuite(answers: Answers, addresses: VerificationV2Addresses = ADDRESSES) {
  const suite = new VerificationV2Suite({ ...RPC, addresses });
  const call = vi.spyOn(suite.provider, 'call').mockImplementation(async (tx) => {
    for (const key of Object.keys(IFACES) as Array<keyof typeof IFACES>) {
      if (String(tx.to) !== addresses[key]) continue;
      const parsed = IFACES[key].parseTransaction({ data: tx.data! })!;
      const answer = answers[key][parsed.name];
      if (!answer) throw new Error(`unexpected ${key}.${parsed.name}`);
      return IFACES[key].encodeFunctionResult(parsed.fragment, typeof answer === 'function' ? answer(...parsed.args) : answer);
    }
    throw new Error(`unexpected call to ${String(tx.to)}`);
  });
  return { suite, call };
}

async function wiringMismatches(answers: Answers, addresses?: VerificationV2Addresses): Promise<string[]> {
  const { suite } = stubbedSuite(answers, addresses);
  const error = await (suite.tee ? suite.assertTeeWiring() : suite.assertWiring()).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(VerificationV2WiringError);
  return (error as VerificationV2WiringError).mismatches;
}

describe('VerificationV2Suite', () => {
  it('accepts one deployment and checks it once', async () => {
    const { suite, call } = stubbedSuite(wired());
    await expect(suite.assertWiring()).resolves.toBeUndefined();
    const reads = call.mock.calls.length;
    await suite.assertWiring();
    expect(call.mock.calls.length).toBe(reads);
  });

  it('keeps working when the owner stops the audit on the rewards contract', async () => {
    const answers = wired();
    answers.verificationRewards.isAudit = [false];
    await expect(stubbedSuite(answers).suite.assertWiring()).resolves.toBeUndefined();
  });

  it.each<[string, (answers: Answers) => void, RegExp]>([
    ['auditor registry gate', (a) => { a.auditorRegistry.emissionsGate = [OTHER]; }, /^auditorRegistry\.emissionsGate\(\) is/],
    ['rewards gate', (a) => { a.verificationRewards.emissionsGate = [OTHER]; }, /^rewards\.emissionsGate\(\) is/],
    ['KBF gate', (a) => { a.kbfAuditsV2.emissionsGate = [OTHER]; }, /^kbf\.emissionsGate\(\) is/],
    ['KBF auditor registry', (a) => { a.kbfAuditsV2.auditorRegistry = [OTHER]; }, /^kbf\.auditorRegistry\(\) is/],
    ['KBF rewards', (a) => { a.kbfAuditsV2.rewards = [OTHER]; }, /^kbf\.rewards\(\) is/],
    ['registry slot', (a) => { a.verificationRegistry.moduleSlotPlusOne = [0]; }, /in no verification registry slot/],
  ])('refuses another %s', async (_name, change, expected) => {
    const answers = wired();
    change(answers);
    const mismatches = await wiringMismatches(answers);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toMatch(expected);
  });

  it('has no TEE client, and reads nothing of the module, on a deployment without it', async () => {
    const { suite, call } = stubbedSuite(wired(), { ...ADDRESSES, teeAttestationAudits: undefined });
    expect(suite.tee).toBeNull();
    expect(suite.addresses).toEqual(ADDRESSES);
    await suite.assertWiring();
    expect(call.mock.calls.some(([tx]) => String(tx.to) === TEE)).toBe(false);
  });

  it('accepts the TEE module in its own slot', async () => {
    const { suite } = stubbedSuite(wiredWithTee(), WITH_TEE);
    expect(suite.tee).toBeInstanceOf(TeeAttestationAuditsClient);
    expect(suite.tee!.contractAddress).toBe(TEE);
    expect(suite.tee!.provider).toBe(suite.provider);
    await expect(suite.assertTeeWiring()).resolves.toBeUndefined();
  });

  it('keeps the core commands working when the owner detached the TEE module', async () => {
    const answers = wiredWithTee();
    answers.verificationRegistry.moduleSlotPlusOne = (module) => [module === TEE ? 0 : 1];
    const { suite } = stubbedSuite(answers, WITH_TEE);
    await expect(suite.assertWiring()).resolves.toBeUndefined();
    await expect(suite.assertTeeWiring()).rejects.toThrow(/teeAttestationAudits is in no verification registry slot/);
  });

  it('compares the TEE module with the auditor registry KBF names now, also after an earlier check', async () => {
    const swapped = address('f5');
    const answers = wiredWithTee();
    const { suite, call } = stubbedSuite(answers, WITH_TEE);
    const base = call.getMockImplementation()!;
    call.mockImplementation(async (tx) => (
      String(tx.to) === swapped ? IFACES.auditorRegistry.encodeFunctionResult('emissionsGate', [GATE]) : base(tx)
    ));
    await suite.assertTeeWiring();
    answers.kbfAuditsV2.auditorRegistry = [swapped];
    await expect(suite.assertTeeWiring()).rejects.toThrow(/tee\.auditorRegistry\(\) is/);
    answers.teeAttestationAudits.auditorRegistry = [swapped];
    await expect(suite.assertTeeWiring()).resolves.toBeUndefined();
    expect(suite.auditorRegistry.contractAddress).toBe(swapped);
  });

  it.each<[string, (answers: Answers) => void, RegExp]>([
    ['gate', (a) => { a.teeAttestationAudits.emissionsGate = [OTHER]; }, /^tee\.emissionsGate\(\) is/],
    ['auditor registry', (a) => { a.teeAttestationAudits.auditorRegistry = [OTHER]; }, /^tee\.auditorRegistry\(\) is/],
    ['identity registry', (a) => { a.teeAttestationAudits.identityRegistry = [OTHER]; }, /^tee\.identityRegistry\(\) is/],
    ['slot', (a) => { a.verificationRegistry.moduleSlotPlusOne = (module) => [module === TEE ? 0 : 1]; }, /^teeAttestationAudits is in no verification registry slot/],
  ])('refuses a TEE module with another %s', async (_name, change, expected) => {
    const answers = wiredWithTee();
    change(answers);
    const mismatches = await wiringMismatches(answers, WITH_TEE);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toMatch(expected);
  });

  it('checks again after a failure', async () => {
    const answers = wired();
    answers.verificationRegistry.moduleSlotPlusOne = [0];
    const { suite } = stubbedSuite(answers);
    await expect(suite.assertWiring()).rejects.toThrow(VerificationV2WiringError);
    answers.verificationRegistry.moduleSlotPlusOne = [1];
    await expect(suite.assertWiring()).resolves.toBeUndefined();
  });

  it('allows reward wiring checks even after KBF is detached from the registry', async () => {
    const answers = wired();
    answers.verificationRegistry.moduleSlotPlusOne = [0];
    const { suite } = stubbedSuite(answers);
    await expect(suite.assertWiring()).rejects.toThrow(VerificationV2WiringError);
    await expect(suite.assertRewardsWiring()).resolves.toBeUndefined();
  });

  it('follows KBF onto a swapped auditor registry that shares the same emissions gate', async () => {
    const swapped = address('f1');
    const answers = wired();
    answers.kbfAuditsV2.auditorRegistry = [swapped];
    const { suite, call } = stubbedSuite(answers);
    const base = call.getMockImplementation()!;
    call.mockImplementation(async (tx) => {
      if (String(tx.to) === swapped) {
        const parsed = IFACES.auditorRegistry.parseTransaction({ data: tx.data! })!;
        if (parsed.name === 'emissionsGate') return IFACES.auditorRegistry.encodeFunctionResult(parsed.fragment, [GATE]);
      }
      return base(tx);
    });
    await expect(suite.assertWiring()).resolves.toBeUndefined();
    expect(suite.auditorRegistry.contractAddress).toBe(swapped);
  });

  it('follows a swapped auditor registry in assertRewardsWiring even when KBF is detached from its slot', async () => {
    const swapped = address('f2');
    const answers = wired();
    answers.verificationRegistry.moduleSlotPlusOne = [0];
    answers.kbfAuditsV2.auditorRegistry = [swapped];
    const { suite, call } = stubbedSuite(answers);
    const base = call.getMockImplementation()!;
    call.mockImplementation(async (tx) => {
      if (String(tx.to) === swapped) {
        const parsed = IFACES.auditorRegistry.parseTransaction({ data: tx.data! })!;
        if (parsed.name === 'emissionsGate') return IFACES.auditorRegistry.encodeFunctionResult(parsed.fragment, [GATE]);
      }
      return base(tx);
    });
    await expect(suite.assertRewardsWiring()).resolves.toBeUndefined();
    expect(suite.auditorRegistry.contractAddress).toBe(swapped);
  });

  it('refreshes the adopted auditor registry after a live KBF swap and after swapping back', async () => {
    const swapped = address('f3');
    const badGateRegistry = address('f4');
    const auditorA = address('c1');
    const auditorB = address('c2');
    const answers = wired();
    const { suite, call } = stubbedSuite(answers);
    const base = call.getMockImplementation()!;
    call.mockImplementation(async (tx) => {
      const target = String(tx.to);
      if (target === ADDRESSES.auditorRegistry || target === swapped || target === badGateRegistry) {
        const parsed = IFACES.auditorRegistry.parseTransaction({ data: tx.data! })!;
        if (parsed.name === 'emissionsGate') {
          return IFACES.auditorRegistry.encodeFunctionResult(parsed.fragment, [target === badGateRegistry ? OTHER : GATE]);
        }
        if (parsed.name === 'canActAt') {
          const who = getAddress(String(parsed.args[0]));
          const allowed = target === swapped ? who === auditorB : who === auditorA;
          return IFACES.auditorRegistry.encodeFunctionResult(parsed.fragment, [allowed]);
        }
      }
      return base(tx);
    });

    // Initial wiring validates on configured registry A (auditorA allowed, auditorB not).
    await expect(suite.assertWiring()).resolves.toBeUndefined();
    expect(suite.auditorRegistry.contractAddress).toBe(ADDRESSES.auditorRegistry);
    expect(await suite.auditorRegistry.canActAt(auditorA, 1n, AUDITOR_ROLE.KBF)).toBe(true);
    expect(await suite.auditorRegistry.canActAt(auditorB, 1n, AUDITOR_ROLE.KBF)).toBe(false);

    // KBF swaps live to registry B (auditorA revoked, auditorB allowed).
    answers.kbfAuditsV2.auditorRegistry = [swapped];
    await suite.refreshAuditorRegistry();
    expect(suite.auditorRegistry.contractAddress).toBe(swapped);
    expect(await suite.auditorRegistry.canActAt(auditorA, 1n, AUDITOR_ROLE.KBF)).toBe(false);
    expect(await suite.auditorRegistry.canActAt(auditorB, 1n, AUDITOR_ROLE.KBF)).toBe(true);

    // Rejects a swap to a registry bound to another emissions gate while preserving the prior client.
    answers.kbfAuditsV2.auditorRegistry = [badGateRegistry];
    await expect(suite.refreshAuditorRegistry()).rejects.toThrow(VerificationV2WiringError);
    expect(suite.auditorRegistry.contractAddress).toBe(swapped);

    // Swapping back to configured registry A restores A cleanly.
    answers.kbfAuditsV2.auditorRegistry = [ADDRESSES.auditorRegistry];
    await suite.refreshAuditorRegistry();
    expect(suite.auditorRegistry.contractAddress).toBe(ADDRESSES.auditorRegistry);
    expect(await suite.auditorRegistry.canActAt(auditorA, 1n, AUDITOR_ROLE.KBF)).toBe(true);
    expect(await suite.auditorRegistry.canActAt(auditorB, 1n, AUDITOR_ROLE.KBF)).toBe(false);
  });

  it('refuses a missing address', () => {
    expect(() => new VerificationV2Suite({ ...RPC, addresses: { ...ADDRESSES, kbfAuditsV2: '' } })).toThrow(/kbfAuditsV2 is missing/);
  });

  it('resolves agent owners in the identity registry KBF names, preserving large bigint IDs', async () => {
    const { suite, call } = stubbedSuite(wired());
    const answerKbf = call.getMockImplementation()!;
    const identity = new Interface(['function ownerOf(uint256 agentId) view returns (address)']);
    const hugeId = (1n << 80n) + 7n;
    const seen: bigint[] = [];
    call.mockImplementation(async (tx) => {
      if (String(tx.to) !== IDENTITY) return answerKbf(tx);
      const [agentId] = identity.decodeFunctionData('ownerOf', tx.data!);
      seen.push(agentId);
      if (agentId === 2n) throw new Error('unknown agent');
      return identity.encodeFunctionResult('ownerOf', [OTHER]);
    });
    const owners = await suite.agentOwners([1, 2n, hugeId]);
    expect(owners[0]).toBe(OTHER);
    expect(owners[1]).toBeInstanceOf(Error);
    expect(owners[2]).toBe(OTHER);
    expect(seen).toContain(hugeId);
    await expect(suite.agentOwner(2)).rejects.toThrow();
  });
});

describe('VerificationV2Suite with the optional modules', () => {
  it('has neither on a deployment without them, and reads nothing of them', async () => {
    const { suite, call } = stubbedSuite(wired());
    expect(suite.boundaries).toBeNull();
    expect(suite.billing).toBeNull();
    expect(Object.keys(suite.addresses)).toEqual(Object.keys(ADDRESSES));
    await suite.assertWiring();
    const targets = new Set(call.mock.calls.map(([tx]) => String(tx.to)));
    expect(targets).toEqual(new Set(Object.values(ADDRESSES)));
  });

  it('takes each one alone, on the suite provider', async () => {
    const boundariesOnly = stubbedSuite(wired(), { ...ADDRESSES, epochBoundaries: MODULES.epochBoundaries.toLowerCase() }).suite;
    expect(boundariesOnly.boundaries).toBeInstanceOf(EpochBoundariesClient);
    expect(boundariesOnly.boundaries!.provider).toBe(boundariesOnly.provider);
    expect(boundariesOnly.addresses.epochBoundaries).toBe(MODULES.epochBoundaries);
    expect(boundariesOnly.billing).toBeNull();

    const { suite } = stubbedSuite(wired(), { ...ADDRESSES, billingAudits: MODULES.billingAudits });
    expect(suite.billing).toBeInstanceOf(BillingAuditsClient);
    expect(suite.billing!.provider).toBe(suite.provider);
    expect(suite.boundaries).toBeNull();
    await expect(suite.assertWiring()).resolves.toBeUndefined();
  });

  it('accepts both on one deployment', async () => {
    await expect(stubbedSuite(wired(), ALL_ADDRESSES).suite.assertWiring()).resolves.toBeUndefined();
  });

  it.each<[string, (answers: Answers) => void, RegExp]>([
    ['boundaries gate', (a) => { a.epochBoundaries.emissionsGate = [OTHER]; }, /^boundaries\.emissionsGate\(\) is/],
    ['billing gate', (a) => { a.billingAudits.emissionsGate = [OTHER]; }, /^billing\.emissionsGate\(\) is/],
    ['billing auditor registry', (a) => { a.billingAudits.auditorRegistry = [OTHER]; }, /^billing\.auditorRegistry\(\) is/],
    ['billing rewards', (a) => { a.billingAudits.rewards = [OTHER]; }, /^billing\.rewards\(\) is/],
    ['billing identity registry', (a) => { a.billingAudits.identityRegistry = [OTHER]; }, /^billing\.identityRegistry\(\) is/],
  ])('refuses another %s, and only with the modules configured', async (_name, change, expected) => {
    const answers = wired();
    change(answers);
    const mismatches = await wiringMismatches(answers, ALL_ADDRESSES);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toMatch(expected);
    await expect(stubbedSuite(answers).suite.assertWiring()).resolves.toBeUndefined();
  });

  it('goes on while the owner has moved only one of KBF and billing to new seller pools', async () => {
    const answers = wired();
    answers.kbfAuditsV2.sellerPools = [OTHER];
    await expect(stubbedSuite(answers, ALL_ADDRESSES).suite.assertWiring()).resolves.toBeUndefined();
  });

  /** A suite on `addresses` over the contracts of `wired()` at `ALL_ADDRESSES`: a view a contract lacks reverts. */
  function suiteOver(addresses: VerificationV2Addresses): VerificationV2Suite {
    const suite = new VerificationV2Suite({ ...RPC, addresses });
    const answers = wired();
    vi.spyOn(suite.provider, 'call').mockImplementation(async (tx) => {
      const key = (Object.keys(IFACES) as Array<keyof typeof IFACES>).find((name) => ALL_ADDRESSES[name] === String(tx.to))!;
      const parsed = IFACES[key].parseTransaction({ data: tx.data! });
      const answer = parsed && answers[key][parsed.name];
      if (!answer) {
        throw makeError('missing revert data', 'CALL_EXCEPTION', {
          action: 'call', data: null, reason: null, transaction: { to: String(tx.to), data: tx.data! }, invocation: null, revert: null,
        });
      }
      return IFACES[key].encodeFunctionResult(parsed.fragment, answer);
    });
    return suite;
  }

  it('refuses modules configured at one another\'s address', async () => {
    const { kbfAuditsV2, billingAudits, epochBoundaries } = ALL_ADDRESSES;
    await expect(suiteOver(ALL_ADDRESSES).assertWiring()).resolves.toBeUndefined();
    const swaps: Array<[Partial<VerificationV2Addresses>, RegExp[]]> = [
      [{ kbfAuditsV2: billingAudits, billingAudits: kbfAuditsV2 }, [/^kbf\.requiredRole\(\) is 4, expected 1$/, /^billing\.requiredRole\(\) is 1, expected 4$/]],
      [{ billingAudits: kbfAuditsV2 }, [/^billing\.requiredRole\(\) is 1,/]],
      [{ epochBoundaries: billingAudits, billingAudits: epochBoundaries }, [/^billing\.requiredRole\(\) is null,/, /^boundaries\.blockhashStore\(\) has no answer/]],
      // These answer `emissionsGate()` with the right gate, the only link the boundaries have.
      [{ epochBoundaries: kbfAuditsV2 }, [/^boundaries\.blockhashStore\(\) has no answer/]],
      [{ epochBoundaries: ADDRESSES.auditorRegistry }, [/^boundaries\.blockhashStore\(\) has no answer/]],
    ];
    for (const [swap, expected] of swaps) {
      const error = await suiteOver({ ...ALL_ADDRESSES, ...swap }).assertWiring().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(VerificationV2WiringError);
      const { mismatches } = error as VerificationV2WiringError;
      expect(mismatches).toHaveLength(expected.length);
      expected.forEach((pattern, index) => expect(mismatches[index]).toMatch(pattern));
    }
  });

  it('goes on without a billing module the owner took out of the registry, and says so', async () => {
    const { suite, call } = stubbedSuite(wired(), ALL_ADDRESSES);
    const answer = call.getMockImplementation()!;
    call.mockImplementation(async (tx) => {
      if (String(tx.to) !== ADDRESSES.verificationRegistry) return answer(tx);
      const parsed = IFACES.verificationRegistry.parseTransaction({ data: tx.data! });
      if (!parsed?.args.toArray().includes(MODULES.billingAudits)) return answer(tx);
      return IFACES.verificationRegistry.encodeFunctionResult(parsed.fragment, [0]);
    });
    await expect(suite.assertWiring()).resolves.toBeUndefined();
    await expect(suite.billingAttached()).resolves.toBe(false);
    await expect(stubbedSuite(wired(), ALL_ADDRESSES).suite.billingAttached()).resolves.toBe(true);
    await expect(stubbedSuite(wired()).suite.billingAttached()).resolves.toBe(false);
  });

  it.each<[string, (answers: Answers) => void]>([
    ['auditor registry', (a) => { a.billingAudits.auditorRegistry = [OTHER]; }],
    ['identity registry', (a) => { a.billingAudits.identityRegistry = [OTHER]; }],
    ['role', (a) => { a.billingAudits.requiredRole = [AUDITOR_ROLE.KBF]; }],
  ])('a billing module out of the registry stops nothing with another %s; put back, it has to match', async (_name, change) => {
    const answers = wired();
    change(answers);
    const { suite, call } = stubbedSuite(answers, ALL_ADDRESSES);
    const answer = call.getMockImplementation()!;
    call.mockImplementation(async (tx) => {
      const parsed = String(tx.to) === ADDRESSES.verificationRegistry ? IFACES.verificationRegistry.parseTransaction({ data: tx.data! }) : null;
      return !parsed?.args.toArray().includes(MODULES.billingAudits)
        ? answer(tx)
        : IFACES.verificationRegistry.encodeFunctionResult(parsed.fragment, [0]);
    });
    await expect(suite.assertWiring()).resolves.toBeUndefined();
    await expect(stubbedSuite(answers, ALL_ADDRESSES).suite.assertWiring()).rejects.toThrow(/billing\./);
  });
});

describe('BillingAuditsClient', () => {
  const reads = (answers: Record<string, unknown[]>) => {
    const all = wired();
    Object.assign(all.billingAudits, answers);
    return stubbedSuite(all, ALL_ADDRESSES).suite.billing!;
  };

  it('decodes statuses, reports and check configs', async () => {
    const billing = reads({
      serviceStatus: [[hash('aa'), 2, 5_000, 2, 8, 7, 9, 1_000]],
      agentBillingStatus: [3, 1, 5_000],
      liveBillingVerdict: [2],
      reportOf: [2, 3],
      reportFlagsOf: [3],
      reportRound: [12],
      checkConfig: [[true, 5_000, 2]],
      creditedAudits: [1],
    });
    expect(await billing.serviceStatus(1, hash('01'))).toEqual({
      modelHash: hash('aa'), verdict: BILLING_VERDICT.FAULT, penaltyBps: 5_000, faultFlags: 2, observedFlags: 8,
      epoch: 7n, validUntilEpoch: 9n, updatedAt: 1_000n,
    });
    expect(await billing.agentBillingStatus(1)).toEqual({ cleanCount: 3, faultCount: 1, penaltyBps: 5_000 });
    expect(await billing.liveBillingVerdict(1, hash('01'))).toBe(BILLING_VERDICT.FAULT);
    expect(await billing.reportOf(hash('02'), OTHER)).toEqual({ verdict: BILLING_VERDICT.FAULT, faultFlags: 3 });
    expect(await billing.reportFlagsOf(hash('02'), OTHER)).toBe(3);
    expect(await billing.reportRound(1, hash('01'))).toBe(12n);
    expect(await billing.checkConfigs()).toEqual(Array.from({ length: 5 }, () => ({ enabled: true, penaltyBps: 5_000, requiredReports: 2 })));
    expect(await billing.creditedAudits(6, OTHER, hash('aa'))).toBe(1n);
  });

  it('decodes ServiceBillingAudited with its auditor and its reporter', async () => {
    const billing = new BillingAuditsClient({ ...RPC, contractAddress: MODULES.billingAudits, deploymentBlock: 10 });
    const iface = IFACES.billingAudits;
    const fragment = iface.getEvent('ServiceBillingAudited')!;
    const log = new EventLog({
      ...iface.encodeEventLog(fragment, [5n, hash('01'), GATE, OTHER, hash('aa'), 2, 3, 4n, 1n, 2n]),
      address: MODULES.billingAudits, blockNumber: 30, index: 1, transactionHash: hash('ab'), blockHash: hash('cd'), transactionIndex: 0, removed: false,
    } as never, iface, fragment);
    const contract = (billing as unknown as { contract(): { queryFilter(event: unknown, from: number, to: number | 'latest'): Promise<EventLog[]> } }).contract();
    vi.spyOn(contract, 'queryFilter').mockResolvedValue([log]);
    vi.spyOn(billing.provider, 'getBlockNumber').mockResolvedValue(40);
    expect(await billing.queryServiceBillingAudits({ agentId: 5n })).toEqual([{
      agentId: 5n, serviceHash: hash('01'), auditor: GATE, reporter: OTHER, modelHash: hash('aa'),
      verdict: BILLING_VERDICT.FAULT, faultFlags: 3, round: 4n, reports: 1, required: 2,
      blockNumber: 30, logIndex: 1, transactionHash: hash('ab'),
    }]);
  });

  it('labels what a check does', () => {
    expect([undefined, { enabled: false, penaltyBps: 5_000, requiredReports: 0 }, { enabled: true, penaltyBps: 0, requiredReports: 2 }, { enabled: true, penaltyBps: 1_000, requiredReports: 2 }]
      .map((config) => [billingCheckMode(config), billingCheckLabel(config)]))
      .toEqual([['disabled', 'disabled'], ['disabled', 'disabled'], ['observe', 'observe'], ['penalty', '10%']]);
  });
});

describe('V2 client reads', () => {
  it('decodes the registry, rewards and KBF structs', async () => {
    const answers = wired();
    Object.assign(answers.verificationRegistry, {
      policyActive: [true],
      currentEpoch: [9],
      enabledSlotsMask: [1],
      agentMultipliers: [9_600, 9_500, true],
      settlementMultipliers: [9_600, 9_500],
      moduleSlot: [[ADDRESSES.kbfAuditsV2, true, 1, 2, 3, 4, false]],
    });
    Object.assign(answers.verificationRewards, {
      isAudit: [false],
      rewardsStartEpoch: [VERIFICATION_REWARDS_OFF],
      maxCreditsPerAuditorPerEpoch: [100],
      epochBudget: [10_000n],
      maxAuditorShareBpsAt: [2_000],
      recipientCredits: [3n],
      epochTotalCredits: [4n],
      claimed: [true],
      pendingAuditorReward: [2_000n, 5_500n],
    });
    answers.kbfAuditsV2.serviceStatus = [[hash('aa'), 2, 7, 9, 1_000, 3]];
    const { suite } = stubbedSuite(answers);
    expect(await suite.registry.policyActive()).toBe(true);
    expect(await suite.registry.currentEpoch()).toBe(9n);
    expect(await suite.registry.enabledSlotsMask()).toBe(1);
    expect(await suite.registry.agentMultipliers(1)).toEqual({ sellerBps: 9_600, buyerBps: 9_500, anyFault: true });
    expect(await suite.registry.settlementMultipliers(1)).toEqual({ sellerBps: 9_600, buyerBps: 9_500 });
    expect(await suite.registry.moduleSlot(0)).toEqual({
      module: ADDRESSES.kbfAuditsV2, enabled: true, minSellerCapBps: 1, minBuyerCapBps: 2, maxSellerBonusBps: 3, maxBuyerBonusBps: 4, canRevokeBonuses: false,
    });
    expect(await suite.rewards.isAudit(ADDRESSES.kbfAuditsV2)).toBe(false);
    expect(await suite.rewards.rewardsStartEpoch()).toBe(VERIFICATION_REWARDS_OFF);
    expect(await suite.rewards.maxCreditsPerAuditorPerEpoch()).toBe(100);
    expect(await suite.rewards.epochBudget(7)).toBe(10_000n);
    expect(await suite.rewards.maxAuditorShareBpsAt(7)).toBe(2_000);
    expect(await suite.rewards.recipientCredits(7, OTHER)).toBe(3n);
    expect(await suite.rewards.epochTotalCredits(7)).toBe(4n);
    expect(await suite.rewards.claimed(7, OTHER)).toBe(true);
    expect(await suite.rewards.pendingAuditorReward(OTHER, 7)).toEqual({ reward: 2_000n, overflowToReserve: 5_500n });
    expect(await suite.kbf.serviceStatus(1, hash('01'))).toEqual({
      modelHash: hash('aa'), verdict: VERIFIER_VERDICT.DIFF, epoch: 7n, validUntilEpoch: 9n, updatedAt: 1_000n, diffChecks: 3,
    });
  });
});

describe('TeeAttestationAuditsClient', () => {
  const report = {
    epoch: 7n, round: 3n, agentId: 5n, owner: OTHER,
    level: TEE_LEVEL.FULL_STACK, imageDigest: hash('ab'), evidenceHash: hash('cd'),
  };

  it('decodes the attestation, round and parameter views', async () => {
    const answers = wiredWithTee();
    const reported = vi.fn(() => [true]);
    Object.assign(answers.teeAttestationAudits, {
      currentEpoch: [7], currentRound: [3], hasReported: reported, reportKey: [hash('0f')], reportCount: [1], confirmed: [false],
      latestAttestation: [[OTHER, 2, 6, 8]], isTeeVerified: [true], quorum: [2], validityEpochs: [2],
      nodeSellerBonusBps: [0], fullStackSellerBonusBps: [2_500],
    });
    const tee = stubbedSuite(answers, WITH_TEE).suite.tee!;
    expect(await tee.currentEpoch()).toBe(7n);
    expect(await tee.currentRound(5)).toBe(3n);
    expect(await tee.hasReported(5, true, GATE)).toBe(true);
    expect(reported).toHaveBeenCalledWith(5n, true, GATE);
    const key = await tee.reportKey(7n, 5n, OTHER, TEE_LEVEL.NODE, hash('ab'), 3n);
    expect(key).toBe(hash('0f'));
    expect(await tee.reportCount(key)).toBe(1);
    expect(await tee.confirmed(key)).toBe(false);
    expect(await tee.latestAttestation(5n)).toEqual({ owner: OTHER, level: TEE_LEVEL.FULL_STACK, auditedEpoch: 6n, validUntilEpoch: 8n });
    expect(await tee.isTeeVerified(5n)).toBe(true);
    expect([await tee.quorum(), await tee.validityEpochs(), await tee.nodeSellerBonusBps(), await tee.fullStackSellerBonusBps()])
      .toEqual([2, 2, 0, 2_500]);
  });

  it('simulates from the auditor exactly what it sends: its own report without a signature, another\'s as it was signed', async () => {
    const tee = new TeeAttestationAuditsClient({ ...RPC, contractAddress: TEE });
    const other = Wallet.createRandom();
    const domain = await tee.signingDomain();
    expect(domain).toEqual({ name: 'AntseedVerification', version: '1', chainId: 31337n, verifyingContract: TEE });
    const signed = await signTeeAudit(other, domain, report);
    expect(recoverAddress(hashTeeAudit(domain, signed), signed.signature)).toBe(other.address);
    // An audit read back from JSON has its ids as decimal strings.
    expect(hashTeeAudit(domain, { ...signed, epoch: '7', round: '3', agentId: '5' })).toBe(hashTeeAudit(domain, signed));
    const audits = [{ ...report, auditor: GATE, signature: '0x' }, signed];

    const call = vi.spyOn(tee.provider, 'call').mockResolvedValue('0x');
    await tee.simulateSubmit(GATE, audits);
    expect(call.mock.calls[0]![0]).toMatchObject({ from: GATE, to: TEE });
    const decoded = tee.iface.parseTransaction({ data: String(call.mock.calls[0]![0].data) })!;
    expect([decoded.name, decoded.args.toArray(true)]).toEqual(['submitTeeAttestations', [[
      [GATE, 7n, 3n, 5n, OTHER, 2n, hash('ab'), hash('cd'), '0x'],
      [other.address, 7n, 3n, 5n, OTHER, 2n, hash('ab'), hash('cd'), signed.signature],
    ]]]);

    const write = vi.fn(async (..._args: unknown[]) => ({ hash: hash('11'), blockNumber: 1, logs: [] }));
    Object.assign(tee, { write });
    await tee.submitTeeAttestations(Wallet.createRandom(), audits);
    const [, method, ...args] = write.mock.calls[0]!;
    expect(tee.iface.encodeFunctionData(method as string, args)).toBe(call.mock.calls[0]![0].data);
  });

  it('names the guards a stale or repeated report reverts with', () => {
    const tee = new TeeAttestationAuditsClient({ ...RPC, contractAddress: TEE });
    for (const name of ['StaleEpoch', 'StaleRound', 'StaleOwner', 'AlreadyReported', 'InvalidSignature', 'NotAuditor', 'SelfAudit', 'UnknownAgent']) {
      const data = tee.iface.encodeErrorResult(name, []);
      expect(tee.errorName(makeError('execution reverted', 'CALL_EXCEPTION', { data } as never))).toBe(name);
    }
  });
});

describe('V2 client writes', () => {
  /** Records what a client sends through `write`, as encoded calldata decoded back by its own ABI. */
  function recordWrites(client: VerificationContractClient) {
    const sent: Array<{ name: string; args: unknown[] }> = [];
    const write = vi.fn(async (_signer: AbstractSigner, method: string, ...args: unknown[]) => {
      const { name, args: decoded } = client.iface.parseTransaction({ data: client.iface.encodeFunctionData(method, args) })!;
      sent.push({ name, args: decoded.toArray(true) });
      return { hash: hash('11'), blockNumber: 1, logs: [] };
    });
    Object.assign(client, { write });
    return sent;
  }
  const signer = Wallet.createRandom();

  it('encodes every owner, auditor and claim write against the contract ABI', async () => {
    const { auditorRegistry, registry, rewards, kbf } = new VerificationV2Suite({ ...RPC, addresses: ADDRESSES });
    const auditorRegistryWrites = recordWrites(auditorRegistry);
    await auditorRegistry.setAuditorRoles(signer, OTHER, AUDITOR_ROLE.KBF);
    await auditorRegistry.setAuditorPayout(signer, OTHER, GATE);
    await auditorRegistry.setAuditorProfile(signer, { name: 'Acme', iconUri: '', url: 'https://acme.example' });
    await auditorRegistry.clearAuditorProfile(signer, OTHER);
    expect(auditorRegistryWrites).toEqual([
      { name: 'setAuditorRoles', args: [OTHER, 1n] },
      { name: 'setAuditorPayout', args: [OTHER, GATE] },
      { name: 'setAuditorProfile', args: ['Acme', '', 'https://acme.example'] },
      { name: 'clearAuditorProfile', args: [OTHER] },
    ]);
    const registryWrites = recordWrites(registry);
    await registry.setPolicyActive(signer, true);
    expect(registryWrites).toEqual([{ name: 'setPolicyActive', args: [true] }]);
    const rewardsWrites = recordWrites(rewards);
    await rewards.setAudit(signer, OTHER, false);
    await rewards.claimAuditorReward(signer, 3);
    await rewards.claimAuditorRewardFor(signer, 4n, GATE);
    expect(rewardsWrites).toEqual([
      { name: 'setAudit', args: [OTHER, false] },
      { name: 'claimAuditorReward', args: [3n] },
      { name: 'claimAuditorRewardFor', args: [4n, GATE] },
    ]);
    const kbfWrites = recordWrites(kbf);
    await kbf.setAuditorRegistry(signer, OTHER);
    expect(kbfWrites).toEqual([{ name: 'setAuditorRegistry', args: [OTHER] }]);
  });

  it('refuses a profile the auditor registry would reject before sending it', async () => {
    const auditorRegistry = new AuditorRegistryClient({ ...RPC, contractAddress: ADDRESSES.auditorRegistry });
    const writes = recordWrites(auditorRegistry);
    await expect(auditorRegistry.setAuditorProfile(signer, { name: '', iconUri: 'javascript:x', url: '' })).rejects.toThrow(/https/);
    expect(writes).toEqual([]);
  });

  it('submits the sender\'s own model audit without a signature', async () => {
    const kbf = new KbfAuditsV2Client({ ...RPC, contractAddress: ADDRESSES.kbfAuditsV2 });
    const writes = recordWrites(kbf);
    const diff = kbfV2CheckFlag(KBF_V2_CHECK.QUESTIONS) | kbfV2CheckFlag(KBF_V2_CHECK.RANDOMNESS);
    await kbf.submitModelAudits(signer, [{
      auditor: signer.address,
      epoch: 7n,
      modelHash: modelHash('model-a'),
      evidenceHash: hash('99'),
      evidenceUri: 'ipfs://bafytest',
      serviceResults: [
        { agentId: 1n, serviceHash: hash('02'), verdict: VERIFIER_VERDICT.DIFF, checks: diff },
        { agentId: 2n, serviceHash: hash('01'), verdict: VERIFIER_VERDICT.SAME, checks: 0 },
      ],
      signature: '0x',
    }]);
    expect(writes).toEqual([{
      name: 'submitModelAudits',
      args: [[[
        signer.address, 7n, modelHash('model-a'), hash('99'), 'ipfs://bafytest',
        [[1n, hash('02'), 2n, 3n], [2n, hash('01'), 1n, 0n]], '0x',
      ]]],
    }]);
  });

  it('signs a model audit in contract order, and sends it as signed, read back from JSON too', async () => {
    const kbf = new KbfAuditsV2Client({ ...RPC, contractAddress: ADDRESSES.kbfAuditsV2 });
    const auditor = Wallet.createRandom();
    const domain = await kbf.signingDomain();
    expect(domain).toEqual({ name: 'AntseedVerification', version: '1', chainId: 31337n, verifyingContract: ADDRESSES.kbfAuditsV2 });
    const signed = await signModelAudit(auditor, domain, {
      expectedEpoch: 7n,
      modelHash: modelHash('model-a'),
      evidenceHash: hash('99'),
      results: [
        { agentId: 10n, serviceHash: hash('01'), verdict: VERIFIER_VERDICT.SAME, checks: 0 },
        { agentId: 9n, serviceHash: hash('02'), verdict: VERIFIER_VERDICT.DIFF, checks: 1 },
      ],
    });
    expect(signed.auditor).toBe(auditor.address);
    expect(signed.serviceResults.map((result) => result.agentId)).toEqual([9n, 10n]);
    const fromJson = JSON.parse(JSON.stringify(signed, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value))) as typeof signed;
    for (const audit of [signed, fromJson]) {
      expect(recoverAddress(hashModelAudit(domain, audit), audit.signature)).toBe(auditor.address);
      const writes = recordWrites(kbf);
      await kbf.submitModelAudits(signer, [{ ...audit, evidenceUri: 'ipfs://bafytest' }]);
      expect(writes).toEqual([{
        name: 'submitModelAudits',
        args: [[[
          auditor.address, 7n, modelHash('model-a'), hash('99'), 'ipfs://bafytest',
          [[9n, hash('02'), 2n, 1n], [10n, hash('01'), 1n, 0n]], signed.signature,
        ]]],
      }]);
    }
  });

  it('submits the sender\'s own billing audit without a signature, and another\'s as it was signed', async () => {
    const billing = new BillingAuditsClient({ ...RPC, contractAddress: MODULES.billingAudits });
    const auditor = Wallet.createRandom();
    const domain = await billing.signingDomain();
    const signed = await signBillingAudit(auditor, domain, {
      expectedEpoch: 7n,
      modelHash: modelHash('model-a'),
      evidenceHash: hash('99'),
      results: [
        { agentId: 2n, serviceHash: hash('01'), verdict: BILLING_VERDICT.CLEAN, faultFlags: 0 },
        { agentId: 1n, serviceHash: hash('02'), verdict: BILLING_VERDICT.FAULT, faultFlags: billingFlag(BILLING_CHECK.TOKENIZER) },
      ],
    });
    expect(recoverAddress(hashBillingAudit(domain, signed), signed.signature)).toBe(auditor.address);
    const writes = recordWrites(billing);
    await billing.submitBillingAudits(signer, [
      { ...signed, evidenceUri: 'ipfs://bafytest' },
      { ...signed, auditor: signer.address, evidenceUri: '', signature: '0x' },
    ]);
    const results = [[1n, hash('02'), 2n, 16n], [2n, hash('01'), 1n, 0n]];
    expect(writes).toEqual([{
      name: 'submitBillingAudits',
      args: [[
        [auditor.address, 7n, modelHash('model-a'), hash('99'), 'ipfs://bafytest', results, signed.signature],
        [signer.address, 7n, modelHash('model-a'), hash('99'), '', results, '0x'],
      ]],
    }]);
  });

  it('puts whole signed audits into transactions of at most 40 results, in order', () => {
    let seller = 0;
    const audit = (results: number) => ({ serviceResults: Array.from({ length: results }, () => ({ agentId: (seller += 1), serviceHash: hash('01') })) });
    const sizes = (...results: number[]) => signedAuditBatches(results.map(audit)).map((batch) => batch.map((entry) => entry.serviceResults.length));
    expect(RESULTS_PER_AUDIT_TRANSACTION).toBe(40);
    expect(sizes()).toEqual([]);
    expect(sizes(20, 20, 1)).toEqual([[20, 20], [1]]);
    expect(sizes(30, 40, 5, 41, 3)).toEqual([[30], [40], [5], [41], [3]]);
  });

  it('keeps the audits of one seller in one transaction, as far as they fit', () => {
    const audit = (name: string, first: number, results: number) => ({
      name, serviceResults: Array.from({ length: results }, (_, index) => ({ agentId: String(first + index), serviceHash: hash('01') })),
    });
    const batches = (...audits: Array<ReturnType<typeof audit>>) => signedAuditBatches(audits).map((batch) => batch.map(({ name }) => name));
    const [diffs, rest, confirmation] = [audit('diffs', 1, 2), audit('rest', 100, 40), audit('confirmation', 1, 2)];
    expect(batches(diffs, rest, confirmation)).toEqual([['diffs', 'confirmation'], ['rest']]);
    // A third audit joins two that share no seller.
    expect(batches(audit('a', 1, 10), audit('other', 100, 30), audit('b', 20, 5), audit('both', 10, 11))).toEqual([['a', 'b', 'both'], ['other']]);
    // Too large for one transaction: split, in order.
    expect(batches(audit('first', 1, 30), audit('second', 1, 30))).toEqual([['first'], ['second']]);
  });
});

describe('KBF V2 event scans', () => {
  function kbfWithLogs(head: number, deploymentBlock?: number, logs: EventLog[] = []) {
    const client = new KbfAuditsV2Client({ ...RPC, contractAddress: ADDRESSES.kbfAuditsV2, ...(deploymentBlock === undefined ? {} : { deploymentBlock }) });
    const contract = (client as unknown as { contract(): { queryFilter: unknown } }).contract();
    const queryFilter = vi.spyOn(contract as { queryFilter(event: unknown, from: number, to: number | 'latest'): Promise<EventLog[]> }, 'queryFilter')
      .mockImplementation(async (_event, from) => logs.filter((log) => log.blockNumber >= from));
    vi.spyOn(client.provider, 'getBlockNumber').mockResolvedValue(head);
    return { client, windows: () => queryFilter.mock.calls.map(([, from, to]) => [from, to]) };
  }

  it('scans from the deployment block to head in 10k windows, and an explicit range as given', async () => {
    const open = kbfWithLogs(25_500, 1_000);
    await open.client.queryModelAudits({ modelHash: modelHash('model-a') });
    expect(open.windows()).toEqual([[1_000, 10_999], [11_000, 20_999], [21_000, 'latest']]);
    const closed = kbfWithLogs(25_500, 1_000);
    await closed.client.queryServiceAudits({ agentId: 9n }, 25_000, 25_100);
    expect(closed.windows()).toEqual([[25_000, 25_100]]);
  });

  it('requires an explicit fromBlock when the deployment block is unknown', async () => {
    const { client, windows } = kbfWithLogs(100);
    await expect(client.queryModelAudits()).rejects.toThrow(/explicit fromBlock/);
    expect(windows()).toEqual([]);
  });

  it('decodes ServiceAudited with its reporter, in log order', async () => {
    const iface = IFACES.kbfAuditsV2;
    const fragment = iface.getEvent('ServiceAudited')!;
    const log = (blockNumber: number, index: number, reports: bigint) => new EventLog({
      ...iface.encodeEventLog(fragment, [5n, hash('01'), GATE, OTHER, hash('aa'), 2, 3, 4n, reports, 2n]),
      address: ADDRESSES.kbfAuditsV2, blockNumber, index, transactionHash: hash('ab'), blockHash: hash('cd'), transactionIndex: 0, removed: false,
    } as never, iface, fragment);
    const { client } = kbfWithLogs(40, 10, [log(30, 1, 2n), log(30, 0, 1n), log(20, 7, 1n)]);
    const events = await client.queryServiceAudits();
    expect(events.map((event) => [event.blockNumber, event.logIndex])).toEqual([[20, 7], [30, 0], [30, 1]]);
    expect(events[2]).toEqual({
      agentId: 5n, serviceHash: hash('01'), auditor: GATE, reporter: OTHER, modelHash: hash('aa'),
      verdict: VERIFIER_VERDICT.DIFF, checks: 3, round: 4n, reports: 2, required: 2,
      blockNumber: 30, logIndex: 1, transactionHash: hash('ab'),
    });
  });
});

describe('shared verification helpers', () => {
  it('normalizes service names before hashing', () => {
    expect(serviceHash('  GPT-5.6-SOL ')).toBe(serviceHash('gpt-5.6-sol'));
  });

  it('orders results by agent, then service hash', () => {
    const result = (agentId: bigint, serviceHash: string) => ({ agentId, serviceHash, verdict: VERIFIER_VERDICT.SAME });
    expect(sortServiceResults([result(2n, hash('01')), result(1n, hash('02')), result(1n, hash('01'))]))
      .toEqual([result(1n, hash('01')), result(1n, hash('02')), result(2n, hash('01'))]);
  });

  it('mirrors the contract verdict enum', () => {
    expect(VERIFIER_VERDICT).toEqual({ NONE: 0, SAME: 1, DIFF: 2, UNDETERMINED: 3 });
  });

  it('validates auditor profile lengths and links', () => {
    expect(() => validateAuditorProfile({ name: 'Acme', iconUri: 'ipfs://bafy', url: 'https://acme.example/a?b=1' })).not.toThrow();
    expect(() => validateAuditorProfile({ name: '', iconUri: '', url: '' })).not.toThrow();
    expect(() => validateAuditorProfile({ name: 'a'.repeat(65), iconUri: '', url: '' })).toThrow(/longer than 64/);
    expect(() => validateAuditorProfile({ name: 'a\nb', iconUri: '', url: '' })).toThrow(/control/);
    for (const bad of ['javascript:alert(1)', 'http://x.example', 'https://', 'https://x.example/a b', 'https://x.example/"x', 'https://x.example/<x>']) {
      expect(() => validateAuditorProfile({ name: '', iconUri: bad, url: '' }), bad).toThrow(/profile icon/);
    }
    expect(() => validateAuditorProfile({ name: '', iconUri: '', url: `https://${'a'.repeat(250)}` })).toThrow(/longer than 256/);
  });

  it('refuses the profile characters the auditor registry refuses', () => {
    // Every printable ASCII character the contract's `isSafeChar` accepts.
    const safe = Array.from({ length: 0x7e - 0x20 }, (_, i) => String.fromCharCode(0x21 + i)).filter((c) => !'"\'<>\\`'.includes(c)).join('');
    for (let i = 0; i < safe.length; i += 60) {
      const part = safe.slice(i, i + 60);
      expect(() => validateAuditorProfile({ name: ` ${part}`, iconUri: `ipfs://${part}`, url: `https://${part}` }), part).not.toThrow();
    }
    for (const bad of ['"', "'", '<', '>', '\\', '`', '\n', '\x00', '\x7f', '\x80', 'é', '\u0430', '\u200b', '\u202e', '😀']) {
      const label = JSON.stringify(bad);
      expect(() => validateAuditorProfile({ name: `a${bad}b`, iconUri: '', url: '' }), label).toThrow(/profile name contains/);
      expect(() => validateAuditorProfile({ name: '', iconUri: `ipfs://a${bad}b`, url: '' }), label).toThrow(/profile icon contains/);
      expect(() => validateAuditorProfile({ name: '', iconUri: '', url: `https://a${bad}b` }), label).toThrow(/profile url contains/);
    }
    expect(() => validateAuditorProfile({ name: 'a b', iconUri: '', url: '' })).not.toThrow();
    expect(() => validateAuditorProfile({ name: '', iconUri: '', url: 'https://a b' })).toThrow(/profile url contains/);
  });
});

describe('VerificationContractClient read cache', () => {
  it('reads without ethers\' 250 ms cache, on the fallback provider and its backends too', async () => {
    const option = (provider: unknown) => (provider as { _getOption(key: string): unknown })._getOption('cacheTimeout');
    const config = { rpcUrl: 'http://127.0.0.1:1', contractAddress: ADDRESSES.verificationRegistry, evmChainId: 31337 };
    expect(option(new VerificationRegistryClient(config).provider)).toBe(-1);
    const { provider } = new VerificationRegistryClient({ ...config, fallbackRpcUrls: ['http://127.0.0.1:2'] });
    const backends = (provider as unknown as { providerConfigs: Array<{ provider: unknown }> }).providerConfigs;
    expect(backends.map((backend) => option(backend.provider))).toEqual([-1, -1]);
    // The fallback provider keeps no option getter: two identical reads within 250 ms must both reach it.
    const perform = vi.spyOn(provider as unknown as { _perform(request: unknown): Promise<unknown> }, '_perform').mockResolvedValue('0x10');
    await provider.getBlockNumber();
    await provider.getBlockNumber();
    expect(perform).toHaveBeenCalledTimes(2);
  });
});

describe('VerificationContractClient.write', () => {
  const ABI = [
    'function ping(uint256 value) external',
    'event Pinged(uint256 value)',
  ] as const;

  class PingClient extends VerificationContractClient {
    constructor(contractAddress: string) {
      super({ rpcUrl: 'http://127.0.0.1:1', contractAddress, evmChainId: 31337 }, ABI);
    }
    ping(signer: AbstractSigner, value: bigint) {
      return this.write(signer, 'ping', value);
    }
  }

  it('decodes logs from the mined receipt without fetching the receipt a second time', async () => {
    const contractAddress = address('d1');
    const client = new PingClient(contractAddress);
    const iface = new Interface(ABI);
    const encoded = iface.encodeEventLog(iface.getEvent('Pinged')!, [42n]);
    const receipt = {
      hash: '0x' + '11'.repeat(32),
      status: 1,
      blockNumber: 123,
      logs: [
        { address: address('ff'), topics: encoded.topics, data: encoded.data },
        { address: contractAddress, topics: encoded.topics, data: encoded.data },
      ],
    } as unknown as TransactionReceipt;
    const getReceipt = vi.spyOn(client.provider, 'getTransactionReceipt').mockResolvedValueOnce(receipt);
    vi.spyOn(client.provider, 'getTransactionCount').mockResolvedValue(0);
    vi.spyOn(client.provider, 'getBlock').mockResolvedValue(null);
    const signer = {
      provider: client.provider,
      getAddress: async () => address('ee'),
      connect() { return signer; },
      estimateGas: async (_tx: TransactionRequest) => 50_000n,
      sendTransaction: async (tx: TransactionRequest): Promise<TransactionResponse> => ({
        hash: receipt.hash,
        from: address('ee'),
        nonce: tx.nonce,
      }) as unknown as TransactionResponse,
    } as unknown as AbstractSigner;

    const result = await client.ping(signer, 42n);
    expect(result.hash).toBe(receipt.hash);
    expect(result.blockNumber).toBe(123);
    expect(result.logs).toHaveLength(1);
    expect(result.logs[0]!.name).toBe('Pinged');
    expect(result.logs[0]!.args[0]).toBe(42n);
    expect(getReceipt).toHaveBeenCalledTimes(1);
  });
});

describe('VerificationV2Suite.firstBlockAtOrAfter', () => {
  it('binary-searches the first block at or after timestamp and returns null past head', async () => {
    const suite = new VerificationV2Suite({ ...RPC, addresses: ADDRESSES });
    // Block N has timestamp 1000 + N * 10 (blocks 0..20 => timestamps 1000..1200).
    vi.spyOn(suite.provider, 'getBlockNumber').mockResolvedValue(20);
    vi.spyOn(suite.provider, 'getBlock').mockImplementation(async (num) => {
      if (typeof num !== 'number') return null;
      return { number: num, timestamp: 1000 + num * 10 } as never;
    });
    expect(await suite.firstBlockAtOrAfter(1000n)).toBe(0n);
    expect(await suite.firstBlockAtOrAfter(1055n)).toBe(6n);
    expect(await suite.firstBlockAtOrAfter(1060n)).toBe(6n);
    expect(await suite.firstBlockAtOrAfter(1055n, 10)).toBe(10n);
    expect(await suite.firstBlockAtOrAfter(1200n)).toBe(20n);
    expect(await suite.firstBlockAtOrAfter(1201n)).toBeNull();
    expect(await suite.firstBlockAtOrAfter(1055n, 21)).toBeNull();
  });

  it('throws when the chain head block is unavailable instead of returning null', async () => {
    const suite = new VerificationV2Suite({ ...RPC, addresses: ADDRESSES });
    vi.spyOn(suite.provider, 'getBlockNumber').mockResolvedValue(20);
    vi.spyOn(suite.provider, 'getBlock').mockResolvedValue(null);
    await expect(suite.firstBlockAtOrAfter(1000n)).rejects.toThrow(/block 20 .* unavailable/);
  });
});
