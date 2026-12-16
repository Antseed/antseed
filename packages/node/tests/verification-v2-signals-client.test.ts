import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AbiCoder, Interface, type AbstractProvider } from 'ethers';
import { AntseedNode } from '../src/node.js';
import { VerificationSignalsClient, VerificationV2SignalsClient } from '../src/payments/evm/verification-signals-client.js';
import { serviceHash } from '../src/payments/evm/verifier-client.js';
import { MULTICALL3_ADDRESS } from '../src/payments/evm/multicall.js';
import {
  BILLING_AUDITS_ABI,
  CAPTIVE_BASE_AUDITS_ABI,
  KBF_AUDITS_V2_ABI,
  TEE_ATTESTATION_AUDITS_ABI,
  VERIFICATION_POINTS_POLICY_V2_ABI,
  VERIFICATION_REGISTRY_ABI,
  type VerificationV2Addresses,
} from '../src/payments/evm/verification/index.js';

const address = (byte: string) => '0x' + byte.repeat(20);
const ADDRESSES: VerificationV2Addresses = {
  auditorRegistry: address('a1'),
  verificationRegistry: address('a2'),
  verificationRewards: address('a3'),
  epochBoundaries: address('a4'),
  kbfAuditsV2: address('a5'),
  billingAudits: address('a6'),
  captiveBaseAudits: address('a7'),
  teeAttestationAudits: address('a8'),
  verificationPointsPolicyV2: address('a9'),
};
const IFACES: Record<string, Interface> = {
  [ADDRESSES.verificationRegistry]: new Interface(VERIFICATION_REGISTRY_ABI),
  [ADDRESSES.verificationPointsPolicyV2]: new Interface(VERIFICATION_POINTS_POLICY_V2_ABI),
  [ADDRESSES.kbfAuditsV2]: new Interface(KBF_AUDITS_V2_ABI),
  [ADDRESSES.billingAudits]: new Interface(BILLING_AUDITS_ABI),
  [ADDRESSES.teeAttestationAudits]: new Interface(TEE_ATTESTATION_AUDITS_ABI),
  [ADDRESSES.captiveBaseAudits]: new Interface(CAPTIVE_BASE_AUDITS_ABI),
};
const MULTICALL_IFACE = new Interface(['function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)']);
const OWNER = address('0b');

interface Chain {
  epoch: number;
  policyActive: boolean;
  model: Record<string, number>;
  billing: Record<string, number>;
  modelStatus: Record<number, [number, number]>;
  multipliers: Record<number, [number, number, boolean]>;
  tee: Record<number, { level: number; until: number; verified: boolean }>;
  captive: Record<number, { tier: number; cap: number; until: number; version?: number }>;
  captiveVersion?: number;
  revert?: Set<string>;
}

function fakeProvider(chain: Chain) {
  const answer = (target: string, data: string): string => {
    const iface = IFACES[target.toLowerCase()];
    if (!iface) throw new Error(`unexpected target ${target}`);
    const parsed = iface.parseTransaction({ data })!;
    if (chain.revert?.has(parsed.name)) throw new Error('revert');
    const fn = iface.getFunction(parsed.name)!;
    const args = parsed.args as unknown as unknown[];
    const agent = args.length > 0 ? Number(args[0]) : 0;
    const key = args.length > 1 ? `${agent}:${String(args[1])}` : '';
    const result = (() => {
      switch (parsed.name) {
        case 'currentEpoch': return [chain.epoch];
        case 'policyActive': return [chain.policyActive];
        case 'liveModelVerdict': return [chain.model[key] ?? 0];
        case 'liveBillingVerdict': return [chain.billing[key] ?? 0];
        case 'modelStatus': return chain.modelStatus[agent] ?? [0, 0];
        case 'agentMultipliers': return chain.multipliers[agent] ?? [10_000, 10_000, false];
        case 'isTeeVerified': return [chain.tee[agent]?.verified ?? false];
        case 'latestAttestation': {
          const tee = chain.tee[agent];
          return [[tee ? OWNER : address('00'), tee?.level ?? 0, 1, tee?.until ?? 0]];
        }
        case 'latestPenalty': {
          const captive = chain.captive[agent];
          return [[Boolean(captive), captive?.tier ?? 0, captive?.cap ?? 0, 0, captive?.version ?? 1, 1, captive?.until ?? 0]];
        }
        case 'paramsVersion': return [chain.captiveVersion ?? 1];
        default: throw new Error(`unexpected ${parsed.name}`);
      }
    })();
    return iface.encodeFunctionResult(fn, result);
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
  const provider = { call, getCode: vi.fn(async () => '0x6080'), provider: undefined } as unknown as AbstractProvider;
  (provider as unknown as { provider: unknown }).provider = provider;
  return { provider, call };
}

const chain = (overrides: Partial<Chain> = {}): Chain => ({
  epoch: 30, policyActive: true, model: {}, billing: {}, modelStatus: {}, multipliers: {}, tee: {}, captive: {}, ...overrides,
});

describe('VerificationV2SignalsClient', () => {
  it('keeps billing faults apart from model DIFFs and reads the registry multiplier', async () => {
    const { provider, call } = fakeProvider(chain({
      model: { [`7:${serviceHash('model-a')}`]: 2, [`7:${serviceHash('model-b')}`]: 1 },
      billing: { [`7:${serviceHash('model-b')}`]: 2, [`7:${serviceHash('model-a')}`]: 1 },
      modelStatus: { 7: [1, 1] },
      multipliers: { 7: [4_000, 4_000, true] },
    }));
    const client = new VerificationV2SignalsClient(provider, ADDRESSES);
    const result = await client.readServiceVerdicts([{ agentId: 7, services: ['Model-A', 'model-b '] }]);
    expect(result.get(7)).toEqual({
      diff: ['model-a'],
      same: ['model-b'],
      billingFault: ['model-b'],
      agent: { sameCount: 1, diffCount: 1, pointsMultiplierBps: 4_000, multipliers: { sellerBps: 4_000, buyerBps: 4_000, anyFault: true } },
    });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('gives no points multiplier while the V2 policy is inactive', async () => {
    const { provider } = fakeProvider(chain({ policyActive: false, multipliers: { 3: [12_000, 10_000, false] } }));
    const result = await new VerificationV2SignalsClient(provider, ADDRESSES).readServiceVerdicts([{ agentId: 3, services: ['m'] }]);
    expect(result.get(3)!.agent!.pointsMultiplierBps).toBeNull();
    expect(result.get(3)!.agent!.multipliers).toEqual({ sellerBps: 12_000, buyerBps: 10_000, anyFault: false });
  });

  it('reports a live TEE attestation and a live captive penalty, and ignores expired ones', async () => {
    const { provider } = fakeProvider(chain({
      tee: { 4: { level: 1, until: 32, verified: true }, 5: { level: 2, until: 29, verified: false } },
      captive: { 4: { tier: 1, cap: 5_000, until: 31 }, 5: { tier: 3, cap: 0, until: 30 } },
    }));
    const result = await new VerificationV2SignalsClient(provider, ADDRESSES).readServiceVerdicts([
      { agentId: 4, services: ['m'] },
      { agentId: 5, services: ['m'] },
    ]);
    expect(result.get(4)!.agent!.tee).toEqual({ level: 1, validUntilEpoch: 32 });
    expect(result.get(4)!.agent!.captive).toEqual({ tier: 1, sellerCapBps: 5_000, validUntilEpoch: 31 });
    expect(result.get(5)!.agent!.tee).toBeUndefined();
    expect(result.get(5)!.agent!.captive).toBeUndefined();
  });

  it('keeps a live captive penalty recorded under older parameters, as the contract\'s live effect does', async () => {
    const { provider } = fakeProvider(chain({
      captiveVersion: 2,
      captive: { 4: { tier: 2, cap: 2_500, until: 33, version: 1 }, 5: { tier: 1, cap: 5_000, until: 33, version: 2 } },
    }));
    const result = await new VerificationV2SignalsClient(provider, ADDRESSES).readServiceVerdicts([
      { agentId: 4, services: ['m'] },
      { agentId: 5, services: ['m'] },
    ]);
    expect(result.get(4)!.agent!.captive).toEqual({ tier: 2, sellerCapBps: 2_500, validUntilEpoch: 33 });
    expect(result.get(5)!.agent!.captive).toEqual({ tier: 1, sellerCapBps: 5_000, validUntilEpoch: 33 });
  });

  it('leaves out an agent with a failed read, so the caller keeps its last good answer', async () => {
    const { provider } = fakeProvider(chain({ revert: new Set(['agentMultipliers']) }));
    const result = await new VerificationV2SignalsClient(provider, ADDRESSES).readServiceVerdicts([{ agentId: 9, services: ['m'] }]);
    expect(result.has(9)).toBe(false);
  });

  it('throws when the epoch cannot be read', async () => {
    const { provider } = fakeProvider(chain({ revert: new Set(['currentEpoch']) }));
    await expect(new VerificationV2SignalsClient(provider, ADDRESSES).readServiceVerdicts([{ agentId: 9, services: ['m'] }]))
      .rejects.toThrow(/currentEpoch/);
  });

  it('reads policyActive at most once an hour', async () => {
    let now = 0;
    const { provider, call } = fakeProvider(chain());
    const client = new VerificationV2SignalsClient(provider, ADDRESSES, () => now);
    const policyCalls = () => call.mock.calls.flatMap(([tx]) => {
      const [requests] = MULTICALL_IFACE.decodeFunctionData('aggregate3', (tx as { data: string }).data) as unknown as [Array<{ target: string }>];
      return requests.filter((request) => request.target.toLowerCase() === ADDRESSES.verificationPointsPolicyV2);
    }).length;
    await client.readServiceVerdicts([{ agentId: 1, services: ['m'] }]);
    now = 30 * 60_000;
    await client.readServiceVerdicts([{ agentId: 2, services: ['m'] }]);
    expect(policyCalls()).toBe(1);
    now = 61 * 60_000;
    await client.readServiceVerdicts([{ agentId: 3, services: ['m'] }]);
    expect(policyCalls()).toBe(2);
  });

  it('falls back to M003 verdicts while V2 policy is inactive and switches to V2 at cutover', async () => {
    let now = 0;
    const state = chain({
      policyActive: false,
      model: { [`7:${serviceHash('m')}`]: 1 },
      modelStatus: { 7: [1, 0] },
      multipliers: { 7: [10_200, 10_200, false] },
    });
    const { provider, call } = fakeProvider(state);
    const m003 = {
      readServiceVerdicts: vi.fn(async () => new Map([[7, {
        diff: ['m'],
        same: [],
        billingFault: [],
        agent: { sameCount: 0, diffCount: 1, pointsMultiplierBps: 9_600 },
      }]])),
    };
    const client = new VerificationV2SignalsClient(provider, ADDRESSES, () => now, m003);

    // Pre-cutover: reads policyActive (false) once and delegates to M003.
    const first = await client.readServiceVerdicts([{ agentId: 7, services: ['m'] }]);
    expect(first.get(7)?.diff).toEqual(['m']);
    expect(first.get(7)?.agent?.pointsMultiplierBps).toBe(9_600);
    expect(call).toHaveBeenCalledTimes(1);
    expect(m003.readServiceVerdicts).toHaveBeenCalledTimes(1);

    // Within TTL: skips V2 multicall entirely and reads M003 directly.
    now = 10 * 60_000;
    const cached = await client.readServiceVerdicts([{ agentId: 7, services: ['m'] }]);
    expect(cached.get(7)?.diff).toEqual(['m']);
    expect(call).toHaveBeenCalledTimes(1);
    expect(m003.readServiceVerdicts).toHaveBeenCalledTimes(2);

    // Cutover flips policyActive on-chain; next hourly refresh switches to V2.
    state.policyActive = true;
    now = 61 * 60_000;
    const post = await client.readServiceVerdicts([{ agentId: 7, services: ['m'] }]);
    expect(post.get(7)?.diff).toEqual([]);
    expect(post.get(7)?.same).toEqual(['m']);
    expect(post.get(7)?.agent?.pointsMultiplierBps).toBe(10_200);
    expect(call).toHaveBeenCalledTimes(2);
    expect(m003.readServiceVerdicts).toHaveBeenCalledTimes(2);
  });
});

describe('AntseedNode verification signals cutover wiring', () => {
  it('wires M003 fallback under VerificationV2SignalsClient when both V2 and M003 are configured', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'antseed-v2-cutover-'));
    const node = new AntseedNode({
      role: 'buyer',
      dataDir: dir,
      payments: {
        enabled: true,
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsAddress: address('c1'),
        verificationV2: ADDRESSES,
        verificationContractAddress: address('e1'),
        verificationResultsAddress: address('e2'),
        verificationPointsPolicyAddress: address('e3'),
      },
    });
    try {
      await (node as any)._initializePayments(dir);
      const client = (node as any)._verificationSignalsClient;
      expect(client).toBeInstanceOf(VerificationV2SignalsClient);
      expect((client as any)._preCutoverFallback).toBeInstanceOf(VerificationSignalsClient);
    } finally {
      (node as any)._rpcHealth?.stop();
      (node as any)._channelStore?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
