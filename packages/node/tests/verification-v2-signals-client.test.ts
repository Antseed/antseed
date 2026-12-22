import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Interface, type AbstractProvider } from 'ethers';
import { AntseedNode } from '../src/node.js';
import { VerificationCutoverSignalsClient } from '../src/payments/evm/verification-cutover-signals-client.js';
import { VerificationSignalsClient } from '../src/payments/evm/verification-signals-client.js';
import { VerificationV2SignalsClient } from '../src/payments/evm/verification-v2-signals-client.js';
import { MULTICALL3_ADDRESS, MULTICALL3_AGGREGATE3 } from '../src/payments/evm/multicall.js';
import type { VerificationV2Addresses } from '../src/payments/chain-config.js';
import {
  KBF_AUDITS_V2_ABI, POINTS_POLICY_REGISTRY_ABI, USAGE_ACCOUNTING_ABI, VERIFICATION_REGISTRY_ABI, serviceHash,
} from '../src/payments/index.js';
import type { PeerInfo } from '../src/types/peer.js';

const address = (byte: string) => '0x' + byte.repeat(20);
const ADDRESSES: VerificationV2Addresses = {
  auditorRegistry: address('a1'),
  verificationRegistry: address('a2'),
  verificationRewards: address('a3'),
  kbfAuditsV2: address('a4'),
};
const POINTS_POLICY_REGISTRY = address('a5');
const REPLACEMENT_POLICY_REGISTRY = address('a6');
const STANDALONE_POLICY = address('a7');
const USAGE_ACCOUNTING = address('a8');
const IFACES: Record<string, Interface> = {
  [ADDRESSES.verificationRegistry]: new Interface(VERIFICATION_REGISTRY_ABI),
  [ADDRESSES.kbfAuditsV2]: new Interface(KBF_AUDITS_V2_ABI),
  [USAGE_ACCOUNTING]: new Interface(USAGE_ACCOUNTING_ABI),
  [POINTS_POLICY_REGISTRY]: new Interface(POINTS_POLICY_REGISTRY_ABI),
  [REPLACEMENT_POLICY_REGISTRY]: new Interface(POINTS_POLICY_REGISTRY_ABI),
  [STANDALONE_POLICY]: new Interface(POINTS_POLICY_REGISTRY_ABI),
};
const MULTICALL_IFACE = new Interface([MULTICALL3_AGGREGATE3]);

interface Chain {
  policyActive: boolean;
  /** `usageAccounting.pointsPolicy()` target address. Defaults to `POINTS_POLICY_REGISTRY`. */
  livePolicy: string;
  /** Registered policy addresses per points-policy registry target (`target.toLowerCase()`). */
  registeredByRegistry: Record<string, Set<string>>;
  /** Targets that do not implement `PointsPolicyRegistry` (revert `isPolicyRegistered` & `policyCount`). */
  nonRegistryTargets: Set<string>;
  /** `agentId:serviceHash` to its live verdict. */
  model: Record<string, number>;
  modelStatus: Record<number, [number, number]>;
  multipliers: Record<number, [number, number, boolean]>;
  /** Methods that revert, for every agent or (as `method:agentId`) for one. */
  revert: Set<string>;
}

function fakeProvider(overrides: Partial<Chain> = {}) {
  const chain: Chain = {
    policyActive: true,
    livePolicy: POINTS_POLICY_REGISTRY,
    registeredByRegistry: {
      [POINTS_POLICY_REGISTRY.toLowerCase()]: new Set([ADDRESSES.verificationRegistry.toLowerCase()]),
      [REPLACEMENT_POLICY_REGISTRY.toLowerCase()]: new Set(),
    },
    nonRegistryTargets: new Set([STANDALONE_POLICY.toLowerCase()]),
    model: {},
    modelStatus: {},
    multipliers: {},
    revert: new Set(),
    ...overrides,
  };
  const answer = (target: string, data: string): string => {
    const targetKey = target.toLowerCase();
    const iface = IFACES[targetKey];
    if (!iface) throw new Error(`unexpected target ${target}`);
    const { name, args, fragment } = iface.parseTransaction({ data })!;
    const agent = args.length > 0 && name !== 'isPolicyRegistered' ? Number(args[0]) : 0;
    if (chain.revert.has(name) || chain.revert.has(`${name}:${agent}`)) throw new Error('revert');
    const result = (() => {
      switch (name) {
        case 'policyActive': return [chain.policyActive];
        case 'usageAccounting': return [USAGE_ACCOUNTING];
        case 'pointsPolicy': return [chain.livePolicy];
        case 'isPolicyRegistered': {
          if (chain.nonRegistryTargets.has(targetKey)) throw new Error('not a registry');
          const policyArg = String(args[0]).toLowerCase();
          return [chain.registeredByRegistry[targetKey]?.has(policyArg) ?? false];
        }
        case 'policyCount': {
          if (chain.nonRegistryTargets.has(targetKey)) throw new Error('not a registry');
          return [BigInt(chain.registeredByRegistry[targetKey]?.size ?? 0)];
        }
        case 'liveModelVerdict': return [chain.model[`${agent}:${String(args[1])}`] ?? 0];
        case 'modelStatus': return chain.modelStatus[agent] ?? [0, 0];
        case 'agentMultipliers': return chain.multipliers[agent] ?? [10_000, 10_000, false];
        default: throw new Error(`unexpected ${name}`);
      }
    })();
    return iface.encodeFunctionResult(fragment, result);
  };
  const call = vi.fn(async (tx: { to?: string; data?: string }): Promise<string> => {
    expect(tx.to?.toLowerCase()).toBe(MULTICALL3_ADDRESS.toLowerCase());
    const [requests] = MULTICALL_IFACE.decodeFunctionData('aggregate3', tx.data!) as unknown as [Array<{ target: string; callData: string }>];
    const results = requests.map((request) => {
      try { return { success: true, returnData: answer(request.target, request.callData) }; }
      catch { return { success: false, returnData: '0x' }; }
    });
    return MULTICALL_IFACE.encodeFunctionResult('aggregate3', [results]);
  });
  const provider = { call, getCode: async () => '0x6080' } as unknown as AbstractProvider;
  (provider as unknown as { provider: unknown }).provider = provider;
  return { provider, call, chain };
}

const LIVE_OPTS = { usageAccounting: USAGE_ACCOUNTING, pointsPolicyRegistry: POINTS_POLICY_REGISTRY };

describe('VerificationV2SignalsClient', () => {
  it('reads verdicts, counts, live settlement policy, and registry multipliers in one round trip', async () => {
    const { provider, call } = fakeProvider({
      model: { [`7:${serviceHash('model-a')}`]: 2, [`7:${serviceHash('model-b')}`]: 1, [`7:${serviceHash('model-c')}`]: 3 },
      modelStatus: { 7: [1, 1] },
      multipliers: { 7: [9_600, 9_500, true] },
    });
    const result = await new VerificationV2SignalsClient(provider, ADDRESSES, LIVE_OPTS).readServiceVerdicts([
      { agentId: 7, services: ['Model-A', 'model-b '] },
      { agentId: 7, services: ['model-a', 'model-c', 'model-d'] },
      { agentId: 0, services: ['model-a'] },
    ]);
    expect([...result]).toEqual([[7, {
      diff: ['model-a'],
      same: ['model-b'],
      agent: { sameCount: 1, diffCount: 1, sellerMultiplierBps: 9_600, buyerMultiplierBps: 9_500, anyFault: true, policyActive: true },
    }]]);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('reads nothing without a valid agent', async () => {
    const { provider, call } = fakeProvider();
    expect((await new VerificationV2SignalsClient(provider, ADDRESSES, LIVE_OPTS).readServiceVerdicts([{ agentId: -1, services: ['m'] }])).size).toBe(0);
    expect(call).not.toHaveBeenCalled();
  });

  it('keeps reading verdicts while the policy is inactive and follows it when it activates', async () => {
    const { provider, chain } = fakeProvider({
      policyActive: false,
      model: { [`7:${serviceHash('m')}`]: 2 },
      modelStatus: { 7: [0, 1] },
      multipliers: { 7: [9_600, 9_600, true] },
    });
    const client = new VerificationV2SignalsClient(provider, ADDRESSES, LIVE_OPTS);
    const read = async () => (await client.readServiceVerdicts([{ agentId: 7, services: ['m'] }])).get(7)!;
    const inactive = await read();
    expect(inactive.diff).toEqual(['m']);
    expect(inactive.agent).toMatchObject({ sellerMultiplierBps: 9_600, policyActive: false });
    chain.policyActive = true;
    expect((await read()).agent?.policyActive).toBe(true);
  });

  it('marks policyActive false when detached or when usageAccounting moves to a replacement policy without V2', async () => {
    const { provider, chain } = fakeProvider({
      policyActive: true,
      model: { [`7:${serviceHash('m')}`]: 2 },
      modelStatus: { 7: [0, 1] },
      multipliers: { 7: [9_600, 9_600, true] },
    });
    const client = new VerificationV2SignalsClient(provider, ADDRESSES, LIVE_OPTS);
    // Detached from the configured pointsPolicyRegistry.
    chain.registeredByRegistry[POINTS_POLICY_REGISTRY.toLowerCase()]!.clear();
    const detached = (await client.readServiceVerdicts([{ agentId: 7, services: ['m'] }])).get(7)!;
    expect(detached.diff).toEqual(['m']);
    expect(detached.agent?.policyActive).toBe(false);
    expect(detached.policyInactive).toBe(true);

    // Re-registered on the old registry, but usageAccounting moved to a replacement registry that does not list V2.
    chain.registeredByRegistry[POINTS_POLICY_REGISTRY.toLowerCase()]!.add(ADDRESSES.verificationRegistry.toLowerCase());
    chain.livePolicy = REPLACEMENT_POLICY_REGISTRY;
    const replaced = (await client.readServiceVerdicts([{ agentId: 7, services: ['m'] }])).get(7)!;
    expect(replaced.agent?.policyActive).toBe(false);
    expect(replaced.policyInactive).toBe(true);

    // Standalone non-registry policy (or an ambiguous follow-up RPC failure) stays unknown: omits agent
    // multipliers without claiming confirmed deactivation, so transient RPC errors cannot clear warm caches.
    chain.livePolicy = STANDALONE_POLICY;
    const standalone = (await client.readServiceVerdicts([{ agentId: 7, services: ['m'] }])).get(7)!;
    expect(standalone.agent).toBeUndefined();
    expect(standalone.policyInactive).toBeUndefined();

    // Direct V2 policy (usageAccounting.pointsPolicy() === verificationRegistry) is incompatible with
    // IAntseedPointsPolicy (4-arg points vs 5-arg IAntseedPointsModifier), so it records zero points and is inactive.
    chain.livePolicy = ADDRESSES.verificationRegistry;
    const direct = (await client.readServiceVerdicts([{ agentId: 7, services: ['m'] }])).get(7)!;
    expect(direct.agent?.policyActive).toBe(false);
    expect(direct.policyInactive).toBe(true);
  });

  it('refuses a read whose own block still has the V1 points policy registered, so a lagging RPC keeps the last good answer', async () => {
    const { provider, chain } = fakeProvider({
      model: { [`7:${serviceHash('model-a')}`]: 2 }, modelStatus: { 7: [0, 1] }, multipliers: { 7: [9_600, 9_600, true] },
    });
    const client = new VerificationV2SignalsClient(provider, ADDRESSES, {
      usageAccounting: USAGE_ACCOUNTING, pointsPolicyRegistry: POINTS_POLICY_REGISTRY, replacedPolicy: STANDALONE_POLICY,
    });
    const queries = [{ agentId: 7, services: ['model-a'] }];
    const registered = chain.registeredByRegistry[POINTS_POLICY_REGISTRY.toLowerCase()]!;
    registered.add(STANDALONE_POLICY.toLowerCase());
    await expect(client.readServiceVerdicts(queries)).rejects.toThrow(/V1 points policy is still registered/);
    registered.delete(STANDALONE_POLICY.toLowerCase());
    expect((await client.readServiceVerdicts(queries)).get(7)?.diff).toEqual(['model-a']);
  });

  it('leaves out an agent when liveModelVerdict fails, but keeps KBF verdicts when points reads fail', async () => {
    const { provider: revertVerdict } = fakeProvider({ revert: new Set(['liveModelVerdict:9']) });
    const verdictResult = await new VerificationV2SignalsClient(revertVerdict, ADDRESSES, LIVE_OPTS).readServiceVerdicts([
      { agentId: 9, services: ['m'] },
      { agentId: 10, services: ['m'] },
    ]);
    expect([...verdictResult.keys()]).toEqual([10]);

    for (const method of ['modelStatus:9', 'agentMultipliers:9', 'policyActive', 'pointsPolicy']) {
      const { provider } = fakeProvider({
        model: { [`9:${serviceHash('m')}`]: 2 },
        modelStatus: { 9: [0, 1] },
        multipliers: { 9: [9_600, 9_600, true] },
        revert: new Set([method]),
      });
      const result = await new VerificationV2SignalsClient(provider, ADDRESSES, LIVE_OPTS).readServiceVerdicts([{ agentId: 9, services: ['m'] }]);
      expect(result.get(9)).toEqual({ diff: ['m'], same: [] });
    }
  });

  it('treats follow-up transport failures in the individual-call fallback as unknown rather than confirmed deactivation', async () => {
    const call = vi.fn(async (tx: { to?: string; data?: string }): Promise<string> => {
      const targetKey = tx.to!.toLowerCase();
      const iface = IFACES[targetKey]!;
      const { name, fragment } = iface.parseTransaction({ data: tx.data! })!;
      if (name === 'policyActive') return iface.encodeFunctionResult(fragment, [true]);
      if (name === 'pointsPolicy') return iface.encodeFunctionResult(fragment, [REPLACEMENT_POLICY_REGISTRY]);
      if (name === 'isPolicyRegistered') {
        if (targetKey === REPLACEMENT_POLICY_REGISTRY.toLowerCase()) throw new Error('HTTP 503');
        return iface.encodeFunctionResult(fragment, [true]);
      }
      if (name === 'liveModelVerdict') return iface.encodeFunctionResult(fragment, [2]);
      if (name === 'modelStatus') return iface.encodeFunctionResult(fragment, [0, 1]);
      if (name === 'agentMultipliers') return iface.encodeFunctionResult(fragment, [9_600, 9_600, true]);
      throw new Error(`unexpected ${name}`);
    });
    // No Multicall3 deployed (`0x`): createCachedMulticallReader uses the individual-call fallback,
    // turning the follow-up HTTP 503 into null.
    const provider = { call, getCode: async () => '0x' } as unknown as AbstractProvider;
    (provider as unknown as { provider: unknown }).provider = provider;

    const verdicts = (await new VerificationV2SignalsClient(provider, ADDRESSES, LIVE_OPTS).readServiceVerdicts([
      { agentId: 7, services: ['m'] },
    ])).get(7)!;
    expect(verdicts.diff).toEqual(['m']);
    expect(verdicts.agent).toBeUndefined();
    expect(verdicts.policyInactive).toBeUndefined();
  });
});

describe('AntseedNode verification signals', () => {
  async function withNode(
    verification: {
      verificationV2?: VerificationV2Addresses;
      verificationContractAddress?: string;
      verificationPointsPolicyAddress?: string;
      usageAccountingAddress?: string;
      pointsPolicyRegistryAddress?: string;
      readProvider?: AbstractProvider;
    },
    run: (node: any) => Promise<void>,
  ): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'antseed-v2-signals-'));
    const node = new AntseedNode({
      role: 'buyer',
      dataDir: dir,
      payments: { enabled: true, rpcUrl: 'http://127.0.0.1:1', chainId: 31337, channelsAddress: address('c1'), ...verification },
    });
    try {
      await (node as any)._initializePayments(dir);
      await run(node);
    } finally {
      (node as any)._rpcHealth?.stop();
      (node as any)._channelStore?.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('reads no verification without the V2 addresses', async () => {
    await withNode({}, async (node) => { expect(node._verificationSignalsClient).toBeNull(); });
  });

  it('with V1 and V2 but no points policy registry, finds it through usage accounting and reads V1 until the cutover', async () => {
    const { provider, chain } = fakeProvider();
    const v1Policy = address('b2');
    const registered = chain.registeredByRegistry[POINTS_POLICY_REGISTRY.toLowerCase()]!.add(v1Policy);
    const both = { verificationV2: ADDRESSES, verificationContractAddress: address('b1'), readProvider: provider };
    await withNode({ ...both, verificationPointsPolicyAddress: v1Policy, usageAccountingAddress: USAGE_ACCOUNTING }, async (node) => {
      const client = node._verificationSignalsClient;
      expect(client).toBeInstanceOf(VerificationCutoverSignalsClient);
      const v1 = vi.spyOn(client._v1, 'readServiceVerdicts').mockResolvedValue(new Map());
      const v2 = vi.spyOn(client._v2, 'readServiceVerdicts').mockResolvedValue(new Map());
      await client.readServiceVerdicts([{ agentId: 7, services: ['model-a'] }]);
      expect([v1.mock.calls.length, v2.mock.calls.length]).toEqual([1, 0]);
      registered.delete(v1Policy);
      await client.readServiceVerdicts([{ agentId: 7, services: ['model-a'] }]);
      expect([v1.mock.calls.length, v2.mock.calls.length]).toEqual([1, 1]);
      // Usage accounting that cannot be read says nothing, so the node keeps its last good answer.
      chain.revert.add('pointsPolicy');
      await expect(client.readServiceVerdicts([{ agentId: 7, services: ['model-a'] }])).rejects.toThrow(/pointsPolicy read failed/);
    });
    // Nothing to check the cutover with: V1 stays, with a warning that names what is missing.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await withNode({ ...both, usageAccountingAddress: USAGE_ACCOUNTING }, async (node) => {
        expect(node._verificationSignalsClient).toBeInstanceOf(VerificationSignalsClient);
      });
      await withNode({ ...both, verificationPointsPolicyAddress: v1Policy }, async (node) => {
        expect(node._verificationSignalsClient).toBeInstanceOf(VerificationSignalsClient);
      });
      expect(warn.mock.calls.map(([line]) => String(line)).filter((line) => /reading V1/.test(line)))
        .toEqual([expect.stringMatching(/verificationPointsPolicyAddress/), expect.stringMatching(/usageAccountingAddress/)]);
    } finally {
      warn.mockRestore();
    }
  });

  it('marks a peer from a V2 read, invalidates detached/replaced/warm caches, and expires stale multipliers independently', async () => {
    const { provider, chain } = fakeProvider({
      model: { [`7:${serviceHash('model-a')}`]: 2, [`8:${serviceHash('model-a')}`]: 1 },
      modelStatus: { 7: [0, 1], 8: [1, 0] },
      multipliers: { 7: [9_600, 9_600, true], 8: [10_200, 10_200, false] },
    });
    await withNode({
      verificationV2: ADDRESSES,
      usageAccountingAddress: USAGE_ACCOUNTING,
      pointsPolicyRegistryAddress: POINTS_POLICY_REGISTRY,
      readProvider: provider,
    }, async (node) => {
      expect(node._verificationSignalsClient).toBeInstanceOf(VerificationV2SignalsClient);
      const t0 = 1_700_000_000_000;
      let now = t0;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const peer = (agentId = 7, peerId = `p-${agentId}`) => ({
          peerId, lastSeen: now, providers: ['x'], onChainAgentId: agentId,
          onChainUsageEpoch: 22, onChainUsageShareBps: 500, onChainPoolPowerShareBps: 500, onChainWashFlagged: false,
          providerPricing: { x: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'Model-A': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } } },
        }) as unknown as PeerInfo;
        const status = { sameCount: 0, diffCount: 1, sellerMultiplierBps: 9_600, buyerMultiplierBps: 9_600, anyFault: true, policyActive: true };

        const first = peer();
        await node._enrichPeersWithVerificationStatus([first]);
        expect(first.onChainDiffServices).toEqual(['model-a']);
        expect(first.onChainVerificationStatus).toEqual(status);
        expect(first.onChainVerificationFetchedAt).toBe(t0);
        expect(first.onChainVerificationAgentFetchedAt).toBe(t0);

        // At T+3m, service verdicts refresh while policyActive reverts: old multiplier stays with its T0 timestamp.
        now = t0 + 3 * 60_000;
        chain.revert.add('policyActive');
        const second = peer();
        await node._enrichPeersWithVerificationStatus([second]);
        expect(second.onChainDiffServices).toEqual(['model-a']);
        expect(second.onChainVerificationStatus).toEqual(status);
        expect(second.onChainVerificationFetchedAt).toBe(t0 + 3 * 60_000);
        expect(second.onChainVerificationAgentFetchedAt).toBe(t0);

        // At T+16m, another partial refresh succeeds for service verdicts while agentMultipliers reverts:
        // the T0 multiplier expires without any manual cache backdating, while fresh DIFF verdicts still apply.
        now = t0 + 16 * 60_000;
        chain.revert.delete('policyActive');
        chain.revert.add('agentMultipliers:7');
        const third = peer();
        await node._enrichPeersWithVerificationStatus([third]);
        expect(third.onChainDiffServices).toEqual(['model-a']);
        expect(third.onChainVerificationFetchedAt).toBe(t0 + 16 * 60_000);
        expect(third.onChainVerificationStatus).toBeUndefined();
        expect(third.onChainVerificationAgentFetchedAt).toBeUndefined();

        // When policyActive is confirmed false while agentMultipliers reverts, clear a fresh active multiplier immediately.
        now = t0 + 20 * 60_000;
        chain.revert.delete('agentMultipliers:7');
        const fourth = peer();
        await node._enrichPeersWithVerificationStatus([fourth]);
        expect(fourth.onChainVerificationStatus).toEqual(status);

        now = t0 + 23 * 60_000;
        chain.policyActive = false;
        chain.revert.add('agentMultipliers:7');
        const fifth = peer();
        await node._enrichPeersWithVerificationStatus([fifth]);
        expect(fifth.onChainDiffServices).toEqual(['model-a']);
        expect(fifth.onChainVerificationStatus).toBeUndefined();
        expect(fifth.onChainVerificationAgentFetchedAt).toBeUndefined();

        // Detaching V2 from pointsPolicyRegistry (while policyActive stays true) clears a cached multiplier immediately
        // even if liveModelVerdict fails in the same batch, while keeping cached service verdicts and timestamp intact.
        now = t0 + 26 * 60_000;
        chain.policyActive = true;
        chain.revert.delete('agentMultipliers:7');
        const sixth = peer();
        await node._enrichPeersWithVerificationStatus([sixth]);
        expect(sixth.onChainVerificationStatus).toEqual(status);
        const sixthAt = sixth.onChainVerificationFetchedAt;

        now = t0 + 29 * 60_000;
        chain.registeredByRegistry[POINTS_POLICY_REGISTRY.toLowerCase()]!.clear();
        chain.revert.add('liveModelVerdict:7');
        const seventh = peer();
        await node._enrichPeersWithVerificationStatus([seventh]);
        expect(seventh.onChainDiffServices).toEqual(['model-a']);
        expect(seventh.onChainVerificationFetchedAt).toBe(sixthAt);
        expect(seventh.onChainVerificationStatus).toBeUndefined();
        expect(seventh.onChainVerificationAgentFetchedAt).toBeUndefined();
        expect(seventh.onChainVerificationPolicyInactive).toBe(true);

        // Moving usageAccounting.pointsPolicy() to a replacement registry without V2 (while the old registry still
        // lists V2) invalidates warm agents in the same batch without wiping their cached service verdicts.
        now = t0 + 32 * 60_000;
        chain.registeredByRegistry[POINTS_POLICY_REGISTRY.toLowerCase()]!.add(ADDRESSES.verificationRegistry.toLowerCase());
        chain.revert.delete('liveModelVerdict:7');
        const warmSeed = peer(7);
        await node._enrichPeersWithVerificationStatus([warmSeed]);
        expect(warmSeed.onChainVerificationStatus).toEqual(status);
        const warmAt = warmSeed.onChainVerificationFetchedAt;
        const warmScoreWithPenalty = warmSeed.onChainReputationScore!;

        // 30s later: agent 7 is still warm (< TTL), agent 8 is stale -> agent 8's RPC discovers policy replacement.
        now = t0 + 32 * 60_000 + 30_000;
        chain.livePolicy = REPLACEMENT_POLICY_REGISTRY;
        const warmPeer = peer(7);
        const stalePeer = peer(8);
        await node._enrichPeersWithVerificationStatus([warmPeer, stalePeer]);
        expect(warmPeer.onChainDiffServices).toEqual(['model-a']);
        expect(warmPeer.onChainVerificationFetchedAt).toBe(warmAt);
        expect(warmPeer.onChainVerificationStatus).toBeUndefined();
        expect(warmPeer.onChainVerificationAgentFetchedAt).toBeUndefined();
        expect(warmPeer.onChainVerificationPolicyInactive).toBe(true);
        expect(warmPeer.onChainReputationScore!).toBeGreaterThan(warmScoreWithPenalty);
        expect(stalePeer.onChainVerificationStatus?.policyActive).toBe(false);
        expect(stalePeer.onChainVerificationPolicyInactive).toBe(true);

        // An ambiguous follow-up failure on a replacement policy does NOT claim confirmed deactivation
        // and keeps valid cached multipliers intact until they age out.
        now = t0 + 35 * 60_000;
        chain.livePolicy = POINTS_POLICY_REGISTRY;
        const freshSeed = peer(7);
        await node._enrichPeersWithVerificationStatus([freshSeed]);
        expect(freshSeed.onChainVerificationStatus).toEqual(status);
        now = t0 + 38 * 60_000;
        chain.livePolicy = STANDALONE_POLICY;
        const followUpFailed = peer(7);
        await node._enrichPeersWithVerificationStatus([followUpFailed]);
        expect(followUpFailed.onChainVerificationStatus).toEqual(status);
        expect(followUpFailed.onChainVerificationPolicyInactive).toBeUndefined();

        // Cold restart: no in-memory cache for agent 9, partial read fails liveModelVerdict while policy is inactive ->
        // peer carries onChainVerificationPolicyInactive=true without faking a service-verdict timestamp.
        chain.livePolicy = REPLACEMENT_POLICY_REGISTRY;
        chain.revert.add('liveModelVerdict:9');
        const coldPeer = peer(9);
        await node._enrichPeersWithVerificationStatus([coldPeer]);
        expect(coldPeer.onChainVerificationFetchedAt).toBeUndefined();
        expect(coldPeer.onChainVerificationStatus).toBeUndefined();
        expect(coldPeer.onChainVerificationPolicyInactive).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  it('disables verification signals instead of throwing when an optional V2 KBF address is malformed', async () => {
    await withNode(
      { verificationV2: { ...ADDRESSES, kbfAuditsV2: 'not-a-valid-address' } },
      async (node) => {
        expect(node._verificationSignalsClient).toBeNull();
      },
    );
  });
});
