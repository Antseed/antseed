import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Interface, type AbstractProvider } from 'ethers';
import { AntseedNode } from '../src/node.js';
import { VerificationV2SignalsClient } from '../src/payments/evm/verification-signals-client.js';
import { MULTICALL3_ADDRESS, MULTICALL3_AGGREGATE3 } from '../src/payments/evm/multicall.js';
import type { VerificationV2Addresses } from '../src/payments/chain-config.js';
import { KBF_AUDITS_V2_ABI, VERIFICATION_REGISTRY_ABI, serviceHash } from '../src/payments/evm/verification/index.js';
import type { PeerInfo } from '../src/types/peer.js';

const address = (byte: string) => '0x' + byte.repeat(20);
const ADDRESSES: VerificationV2Addresses = {
  auditorRegistry: address('a1'),
  verificationRegistry: address('a2'),
  verificationRewards: address('a3'),
  kbfAuditsV2: address('a4'),
};
const POINTS_POLICY_REGISTRY = address('a5');
const IFACES: Record<string, Interface> = {
  [ADDRESSES.verificationRegistry]: new Interface(VERIFICATION_REGISTRY_ABI),
  [ADDRESSES.kbfAuditsV2]: new Interface(KBF_AUDITS_V2_ABI),
  [POINTS_POLICY_REGISTRY]: new Interface(['function isPolicyRegistered(address policy) external view returns (bool)']),
};
const MULTICALL_IFACE = new Interface([MULTICALL3_AGGREGATE3]);

interface Chain {
  policyActive: boolean;
  policyRegistered: boolean;
  /** `agentId:serviceHash` to its live verdict. */
  model: Record<string, number>;
  modelStatus: Record<number, [number, number]>;
  multipliers: Record<number, [number, number, boolean]>;
  /** Methods that revert, for every agent or (as `method:agentId`) for one. */
  revert: Set<string>;
}

function fakeProvider(overrides: Partial<Chain> = {}) {
  const chain: Chain = { policyActive: true, policyRegistered: true, model: {}, modelStatus: {}, multipliers: {}, revert: new Set(), ...overrides };
  const answer = (target: string, data: string): string => {
    const iface = IFACES[target.toLowerCase()];
    if (!iface) throw new Error(`unexpected target ${target}`);
    const { name, args, fragment } = iface.parseTransaction({ data })!;
    const agent = args.length > 0 && name !== 'isPolicyRegistered' ? Number(args[0]) : 0;
    if (chain.revert.has(name) || chain.revert.has(`${name}:${agent}`)) throw new Error('revert');
    const result = (() => {
      switch (name) {
        case 'policyActive': return [chain.policyActive];
        case 'isPolicyRegistered': return [chain.policyRegistered];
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

describe('VerificationV2SignalsClient', () => {
  it('reads verdicts, counts and registry multipliers in one round trip', async () => {
    const { provider, call } = fakeProvider({
      model: { [`7:${serviceHash('model-a')}`]: 2, [`7:${serviceHash('model-b')}`]: 1, [`7:${serviceHash('model-c')}`]: 3 },
      modelStatus: { 7: [1, 1] },
      multipliers: { 7: [9_600, 9_500, true] },
    });
    const result = await new VerificationV2SignalsClient(provider, ADDRESSES).readServiceVerdicts([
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
    expect((await new VerificationV2SignalsClient(provider, ADDRESSES).readServiceVerdicts([{ agentId: -1, services: ['m'] }])).size).toBe(0);
    expect(call).not.toHaveBeenCalled();
  });

  it('keeps reading verdicts while the policy is inactive and follows it when it activates', async () => {
    const { provider, chain } = fakeProvider({
      policyActive: false,
      model: { [`7:${serviceHash('m')}`]: 2 },
      modelStatus: { 7: [0, 1] },
      multipliers: { 7: [9_600, 9_600, true] },
    });
    const client = new VerificationV2SignalsClient(provider, ADDRESSES);
    const read = async () => (await client.readServiceVerdicts([{ agentId: 7, services: ['m'] }])).get(7)!;
    const inactive = await read();
    expect(inactive.diff).toEqual(['m']);
    expect(inactive.agent).toMatchObject({ sellerMultiplierBps: 9_600, policyActive: false });
    chain.policyActive = true;
    expect((await read()).agent?.policyActive).toBe(true);
  });

  it('marks policyActive false when the registry is detached from pointsPolicyRegistry', async () => {
    const { provider, chain } = fakeProvider({
      policyActive: true,
      policyRegistered: false,
      model: { [`7:${serviceHash('m')}`]: 2 },
      modelStatus: { 7: [0, 1] },
      multipliers: { 7: [9_600, 9_600, true] },
    });
    const client = new VerificationV2SignalsClient(provider, ADDRESSES, { pointsPolicyRegistry: POINTS_POLICY_REGISTRY });
    const detached = (await client.readServiceVerdicts([{ agentId: 7, services: ['m'] }])).get(7)!;
    expect(detached.diff).toEqual(['m']);
    expect(detached.agent?.policyActive).toBe(false);
    chain.policyRegistered = true;
    const registered = (await client.readServiceVerdicts([{ agentId: 7, services: ['m'] }])).get(7)!;
    expect(registered.agent?.policyActive).toBe(true);
  });

  it('leaves out an agent when liveModelVerdict fails, but keeps KBF verdicts when points reads fail', async () => {
    const { provider: revertVerdict } = fakeProvider({ revert: new Set(['liveModelVerdict:9']) });
    const verdictResult = await new VerificationV2SignalsClient(revertVerdict, ADDRESSES).readServiceVerdicts([
      { agentId: 9, services: ['m'] },
      { agentId: 10, services: ['m'] },
    ]);
    expect([...verdictResult.keys()]).toEqual([10]);

    for (const method of ['modelStatus:9', 'agentMultipliers:9', 'policyActive']) {
      const { provider } = fakeProvider({
        model: { [`9:${serviceHash('m')}`]: 2 },
        modelStatus: { 9: [0, 1] },
        multipliers: { 9: [9_600, 9_600, true] },
        revert: new Set([method]),
      });
      const result = await new VerificationV2SignalsClient(provider, ADDRESSES).readServiceVerdicts([{ agentId: 9, services: ['m'] }]);
      expect(result.get(9)).toEqual({ diff: ['m'], same: [] });
    }
  });
});

describe('AntseedNode verification signals', () => {
  async function withNode(verification: { verificationV2?: VerificationV2Addresses }, run: (node: any) => Promise<void>): Promise<void> {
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

  it('marks a peer from a V2 read and expires stale agent multipliers independently of service verdict refreshes', async () => {
    await withNode({ verificationV2: ADDRESSES }, async (node) => {
      expect(node._verificationSignalsClient).toBeInstanceOf(VerificationV2SignalsClient);
      const { provider, chain } = fakeProvider({
        model: { [`7:${serviceHash('model-a')}`]: 2 },
        modelStatus: { 7: [0, 1] },
        multipliers: { 7: [9_600, 9_600, true] },
      });
      node._verificationSignalsClient = new VerificationV2SignalsClient(provider, ADDRESSES);
      const t0 = 1_700_000_000_000;
      let now = t0;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const peer = () => ({
          peerId: 'p', lastSeen: now, providers: ['x'], onChainAgentId: 7,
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

        // Even if a service verdict read fails in the same batch as policy deactivation, clear the cached multiplier
        // immediately while keeping the prior service verdict timestamp intact.
        now = t0 + 26 * 60_000;
        chain.policyActive = true;
        chain.revert.delete('agentMultipliers:7');
        const sixth = peer();
        await node._enrichPeersWithVerificationStatus([sixth]);
        expect(sixth.onChainVerificationStatus).toEqual(status);
        const sixthAt = sixth.onChainVerificationFetchedAt;

        now = t0 + 29 * 60_000;
        chain.policyActive = false;
        chain.revert.add('liveModelVerdict:7');
        const seventh = peer();
        await node._enrichPeersWithVerificationStatus([seventh]);
        expect(seventh.onChainDiffServices).toEqual(['model-a']);
        expect(seventh.onChainVerificationFetchedAt).toBe(sixthAt);
        expect(seventh.onChainVerificationStatus).toBeUndefined();
        expect(seventh.onChainVerificationAgentFetchedAt).toBeUndefined();
      } finally {
        nowSpy.mockRestore();
      }
    });
  });
});
