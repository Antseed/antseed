import { describe, expect, it, vi } from 'vitest';
import { EventLog, Interface, Wallet, getAddress, makeError, type AbstractSigner, type TransactionReceipt, type TransactionRequest, type TransactionResponse } from 'ethers';
import type { VerificationV2Addresses } from '../src/payments/chain-config.js';
import {
  AUDITOR_ROLE,
  AUDITOR_REGISTRY_ABI,
  AuditorRegistryClient,
  KBF_AUDITS_V2_ABI,
  KBF_V2_CHECK,
  KbfAuditsV2Client,
  TEE_ATTESTATION_AUDITS_ABI,
  TEE_LEVEL,
  TeeAttestationAuditsClient,
  VERIFICATION_REGISTRY_ABI,
  VERIFICATION_REWARDS_ABI,
  VERIFICATION_REWARDS_OFF,
  VerificationContractClient,
  VerificationRegistryClient,
  VerificationV2Suite,
  VerificationV2WiringError,
  VERIFIER_VERDICT,
  kbfV2CheckFlag,
  modelHash,
  serviceHash,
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
const TEE = address('a5');
const WITH_TEE: VerificationV2Addresses = { ...ADDRESSES, teeAttestationAudits: TEE };
const GATE = address('b1');
const IDENTITY = address('b2');
const OTHER = address('ee');
const RPC = { rpcUrl: 'http://127.0.0.1:1', evmChainId: 31337 };
const IFACES = {
  auditorRegistry: new Interface(AUDITOR_REGISTRY_ABI),
  verificationRegistry: new Interface(VERIFICATION_REGISTRY_ABI),
  verificationRewards: new Interface(VERIFICATION_REWARDS_ABI),
  kbfAuditsV2: new Interface(KBF_AUDITS_V2_ABI),
  teeAttestationAudits: new Interface(TEE_ATTESTATION_AUDITS_ABI),
};
/** The answer of each view, or a function of its arguments. */
type Answers = { [K in keyof typeof IFACES]: Record<string, unknown[] | ((...args: unknown[]) => unknown[])> };

/** One deployment, wired as M006 leaves it. */
const wired = (): Answers => ({
  auditorRegistry: { emissionsGate: [GATE] },
  verificationRegistry: { emissionsGate: [GATE], moduleSlotPlusOne: [1] },
  verificationRewards: { emissionsGate: [GATE] },
  kbfAuditsV2: {
    emissionsGate: [GATE],
    auditorRegistry: [ADDRESSES.auditorRegistry],
    rewards: [ADDRESSES.verificationRewards],
    identityRegistry: [IDENTITY],
  },
  teeAttestationAudits: {},
});

/** The same deployment after M007: the TEE module in slot 1. */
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
      if (String(tx.to) !== WITH_TEE[key]) continue;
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
  const input = {
    expectedEpoch: 7n, expectedRound: 3n, agentId: 5n, expectedOwner: OTHER,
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

  it('simulates from the auditor exactly what it sends', async () => {
    const tee = new TeeAttestationAuditsClient({ ...RPC, contractAddress: TEE });
    const call = vi.spyOn(tee.provider, 'call').mockResolvedValue('0x');
    await tee.simulateAttestation(GATE, input);
    expect(call.mock.calls[0]![0]).toMatchObject({ from: GATE, to: TEE });
    const decoded = tee.iface.parseTransaction({ data: String(call.mock.calls[0]![0].data) })!;
    expect([decoded.name, decoded.args.toArray()]).toEqual(['submitTeeAttestation', [7n, 3n, 5n, OTHER, 2n, hash('ab'), hash('cd')]]);

    const write = vi.fn(async (..._args: unknown[]) => ({ hash: hash('11'), blockNumber: 1, logs: [] }));
    Object.assign(tee, { write });
    await tee.submitTeeAttestation(Wallet.createRandom(), input);
    const [, method, ...args] = write.mock.calls[0]!;
    expect(tee.iface.encodeFunctionData(method as string, args)).toBe(call.mock.calls[0]![0].data);
  });

  it('names the guards a stale or repeated report reverts with', () => {
    const tee = new TeeAttestationAuditsClient({ ...RPC, contractAddress: TEE });
    for (const name of ['StaleEpoch', 'StaleRound', 'StaleOwner', 'AlreadyReported', 'NotAuditor', 'SelfAudit', 'UnknownAgent']) {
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

  it('submits a model audit with results in contract order', async () => {
    const kbf = new KbfAuditsV2Client({ ...RPC, contractAddress: ADDRESSES.kbfAuditsV2 });
    const writes = recordWrites(kbf);
    const diff = kbfV2CheckFlag(KBF_V2_CHECK.QUESTIONS) | kbfV2CheckFlag(KBF_V2_CHECK.RANDOMNESS);
    await kbf.submitModelAudit(signer, {
      expectedEpoch: 7n,
      modelHash: modelHash('model-a'),
      evidenceHash: hash('99'),
      evidenceUri: 'ipfs://bafytest',
      results: [
        { agentId: 2n, serviceHash: hash('01'), verdict: VERIFIER_VERDICT.SAME, checks: 0 },
        { agentId: 1n, serviceHash: hash('02'), verdict: VERIFIER_VERDICT.DIFF, checks: diff },
      ],
    });
    expect(writes).toEqual([{
      name: 'submitModelAudit',
      args: [7n, modelHash('model-a'), hash('99'), 'ipfs://bafytest', [[1n, hash('02'), 2n, 3n], [2n, hash('01'), 1n, 0n]]],
    }]);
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
