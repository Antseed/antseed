import { describe, expect, it, vi } from 'vitest';
import { AbiCoder, Interface, type AbstractProvider } from 'ethers';
import { TrustSignalsClient } from '../src/payments/evm/trust-signals-client.js';
import { MULTICALL3_ADDRESS } from '../src/payments/evm/multicall.js';

const REGISTRY = '0x' + '11'.repeat(20);
const CHANNELS = '0x' + '22'.repeat(20);
const POOLS = '0x' + '33'.repeat(20);
const USAGE = '0x' + '44'.repeat(20);
const WASH = '0x' + '55'.repeat(20);
const SELLER_A = '0x' + 'aa'.repeat(20);
const SELLER_B = '0x' + 'bb'.repeat(20);
const SELLER_C = '0x' + 'cc'.repeat(20);
/** Proven wash trader that gave up its agent id. */
const SELLER_D = '0x' + 'dd'.repeat(20);
/** No agent id, and its wash verdict cannot be read. */
const SELLER_E = '0x' + 'ee'.repeat(20);

const MULTICALL_IFACE = new Interface(['function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)']);
const IFACE = new Interface([
  'function getAgentId(address seller) view returns (uint256)',
  'function getAgentStats(uint256 agentId) view returns (uint64 channelCount, uint64 ghostCount, uint256 totalVolumeUsdc, uint64 lastSettledAt)',
  'function poolWeightAtEpoch(uint256 agentId, uint256 epoch) view returns (uint256)',
  'function poolActiveStakeAtEpoch(uint256 agentId, uint256 epoch) view returns (uint256)',
  'function totalPowerWeightAtEpoch(uint256 epoch) view returns (uint256)',
  'function currentEpoch() view returns (uint256)',
  'function sellerPointsByEpoch(uint256 epoch, address seller) view returns (uint256)',
  'function totalPoolPointsByEpoch(uint256 epoch) view returns (uint256)',
  'function isProvenWashTrader(address seller) view returns (bool)',
  'function provenWashShareBps(address seller) view returns (uint256)',
]);
const coder = AbiCoder.defaultAbiCoder();

/** Simulates the contracts; throws for unknown sellers like a reverting read. */
function answer(target: string, data: string): string {
  const parsed = IFACE.parseTransaction({ data })!;
  const [arg0, arg1] = parsed.args as unknown[];
  const seller = typeof arg0 === 'string' ? arg0.toLowerCase() : typeof arg1 === 'string' ? arg1.toLowerCase() : undefined;
  const agentOf: Record<string, bigint> = { [SELLER_A]: 7n, [SELLER_B]: 8n };
  switch (parsed.name) {
    case 'getAgentId': return coder.encode(['uint256'], [agentOf[seller!] ?? 0n]);
    case 'currentEpoch': return coder.encode(['uint256'], [22n]);
    case 'isProvenWashTrader':
      if (seller === SELLER_E) throw new Error('revert');
      return coder.encode(['bool'], [seller === SELLER_B || seller === SELLER_D]);
    case 'provenWashShareBps': return coder.encode(['uint256'], [seller === SELLER_B ? 4_000n : 0n]);
    case 'getAgentStats': return coder.encode(['uint64', 'uint64', 'uint256', 'uint64'], [120n, 3n, 9_000_000_000n, 1_700_000_000n]);
    case 'totalPowerWeightAtEpoch': return coder.encode(['uint256'], [4_000n * 10n ** 18n]);
    case 'poolWeightAtEpoch': return coder.encode(['uint256'], [(arg0 === 7n ? 1_000n : 0n) * 10n ** 18n]);
    case 'poolActiveStakeAtEpoch': return coder.encode(['uint256'], [arg0 === 7n ? 125n * 10n ** 17n : 0n]);
    case 'sellerPointsByEpoch': return coder.encode(['uint256'], [arg0 === 21n && seller === SELLER_A ? 90_000_000n : 0n]);
    case 'totalPoolPointsByEpoch': return coder.encode(['uint256'], [arg0 === 21n ? 360_000_000n : 0n]);
    default: throw new Error(`unexpected ${parsed.name} on ${target}`);
  }
}

/** `failing` names calls that fail inside a batch that succeeds, `fails` picks single ones. */
function fakeProvider(multicall: boolean, failing: ReadonlySet<string> = new Set(), fails: (name: string, data: string) => boolean = () => false) {
  const calls = vi.fn(async (tx: { to?: string; data?: string }): Promise<string> => {
    if (tx.to?.toLowerCase() === MULTICALL3_ADDRESS.toLowerCase()) {
      const [requests] = MULTICALL_IFACE.decodeFunctionData('aggregate3', tx.data!) as unknown as [Array<{ target: string; callData: string }>];
      const results = requests.map((request) => {
        const { name } = IFACE.parseTransaction({ data: request.callData })!;
        if (failing.has(name) || fails(name, request.callData.toLowerCase())) return { success: false, returnData: '0x' };
        try { return { success: true, returnData: answer(request.target, request.callData) }; }
        catch { return { success: false, returnData: '0x' }; }
      });
      return MULTICALL_IFACE.encodeFunctionResult('aggregate3', [results]);
    }
    const { name } = IFACE.parseTransaction({ data: tx.data! })!;
    if (failing.has(name) || fails(name, tx.data!.toLowerCase())) throw new Error('HTTP 429');
    return answer(tx.to!, tx.data!);
  });
  const provider = { call: calls, getCode: vi.fn(async () => (multicall ? '0x6080' : '0x')), provider: undefined } as unknown as AbstractProvider;
  (provider as unknown as { provider: unknown }).provider = provider;
  return { provider, calls };
}

const addresses = { sellerRegistry: REGISTRY, channels: CHANNELS, sellerPools: POOLS, usageAccounting: USAGE, washTradingRegistry: WASH };

describe('TrustSignalsClient', () => {
  it('reads every signal for a batch of sellers in two multicall round trips', async () => {
    const { provider, calls } = fakeProvider(true);
    const client = new TrustSignalsClient(provider, addresses);
    const signals = await client.read([SELLER_A, SELLER_B, SELLER_C]);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(signals.get(SELLER_C)).toBeUndefined();
    expect(signals.get(SELLER_A)).toEqual({
      agentId: 7, channelCount: 120, ghostCount: 3, totalVolumeUsdcMicros: 9_000_000_000, lastSettledAtSec: 1_700_000_000,
      usageEpoch: 22, usageShareBps: 2_500, usageLastEpochUsdcMicros: 90_000_000,
      poolStakeAnts: 12.5, poolPowerShareBps: 2_500, washFlagged: false, washShareBps: 0,
    });
    expect(signals.get(SELLER_B)).toMatchObject({ agentId: 8, washFlagged: true, washShareBps: 4_000, poolPowerShareBps: 0, poolStakeAnts: 0, usageShareBps: 0, usageLastEpochUsdcMicros: 0 });
    // The Multicall3 probe runs once per client, not per read.
    await client.read([SELLER_A]);
    expect(provider.getCode).toHaveBeenCalledTimes(1);
  });

  it('skips unconfigured contracts and leaves their signals undefined', async () => {
    const { provider } = fakeProvider(true);
    const client = new TrustSignalsClient(provider, { sellerRegistry: REGISTRY, channels: CHANNELS });
    const signals = await client.read([SELLER_A]);
    expect(signals.get(SELLER_A)).toEqual({ agentId: 7, channelCount: 120, ghostCount: 3, totalVolumeUsdcMicros: 9_000_000_000, lastSettledAtSec: 1_700_000_000 });
  });

  it('reads call by call when only the Multicall3 check fails, and checks again next time', async () => {
    const { provider, calls } = fakeProvider(true);
    vi.mocked(provider.getCode).mockRejectedValue(new Error('eth_getCode is not allowed'));
    const client = new TrustSignalsClient(provider, addresses);
    const complete = { agentId: 7, channelCount: 120, usageShareBps: 2_500, poolPowerShareBps: 2_500, washFlagged: false };
    expect((await client.readWithMisses([SELLER_A])).signals.get(SELLER_A)).toMatchObject(complete);
    const usesMulticall = () => calls.mock.calls.some(([tx]) => tx.to?.toLowerCase() === MULTICALL3_ADDRESS.toLowerCase());
    expect(usesMulticall()).toBe(false);
    vi.mocked(provider.getCode).mockClear().mockResolvedValue('0x6080');
    expect((await client.readWithMisses([SELLER_A])).signals.get(SELLER_A)).toMatchObject(complete);
    expect(provider.getCode).toHaveBeenCalledTimes(1);
    expect(usesMulticall()).toBe(true);
  });

  it('leaves out a seller when the Multicall3 check and one of its calls fail, except for its wash verdict', async () => {
    const { provider } = fakeProvider(true, new Set(['getAgentStats']));
    vi.mocked(provider.getCode).mockRejectedValue(new Error('eth_getCode is not allowed'));
    const { signals, unregistered, washOnly } = await new TrustSignalsClient(provider, addresses).readWithMisses([SELLER_A, SELLER_B]);
    expect([signals.size, unregistered.size]).toEqual([0, 0]);
    expect([...washOnly ?? []]).toEqual([[SELLER_B, { washShareBps: 4_000 }]]);
  });

  it('keeps the wash verdict of a seller without an agent id', async () => {
    const client = new TrustSignalsClient(fakeProvider(true).provider, addresses);
    const { signals, unregistered } = await client.readWithMisses([SELLER_C, SELLER_D]);
    expect([...unregistered]).toEqual([SELLER_C]);
    expect([...signals]).toEqual([[SELLER_D, { agentId: 0, washFlagged: true, washShareBps: 0 }]]);
    // The plain read still leaves out every seller without an agent id.
    expect([...(await client.read([SELLER_A, SELLER_C, SELLER_D])).keys()]).toEqual([SELLER_A]);
  });

  it('counts a seller as unregistered only when its wash verdict was read or no registry is configured', async () => {
    const { provider } = fakeProvider(true);
    const read = await new TrustSignalsClient(provider, addresses).readWithMisses([SELLER_C, SELLER_E]);
    expect([...read.unregistered]).toEqual([SELLER_C]);
    expect(read.signals.size).toBe(0);
    const { washTradingRegistry: _, ...withoutRegistry } = addresses;
    expect([...(await new TrustSignalsClient(provider, withoutRegistry).readWithMisses([SELLER_E])).unregistered]).toEqual([SELLER_E]);
  });

  it.each([
    'currentEpoch', 'isProvenWashTrader', 'provenWashShareBps', 'getAgentStats', 'totalPowerWeightAtEpoch',
    'poolWeightAtEpoch', 'poolActiveStakeAtEpoch', 'totalPoolPointsByEpoch', 'sellerPointsByEpoch',
  ])('leaves a registered seller out of both results when its %s call fails, and reads it again next time', async (method) => {
    const failing = new Set([method]);
    const client = new TrustSignalsClient(fakeProvider(true, failing).provider, addresses);
    const { signals, unregistered, agentIds } = await client.readWithMisses([SELLER_A]);
    expect(signals.size).toBe(0);
    expect(unregistered.size).toBe(0);
    // Its agent id is confirmed all the same.
    expect([...agentIds ?? []]).toEqual([[SELLER_A, 7]]);
    failing.clear();
    const complete = await client.readWithMisses([SELLER_A]);
    expect('agentIds' in complete).toBe(false);
    expect(complete.signals.get(SELLER_A)).toMatchObject({ usageShareBps: 2_500, poolPowerShareBps: 2_500, channelCount: 120 });
  });

  it.each([
    'getAgentId', 'provenWashShareBps', 'currentEpoch', 'getAgentStats', 'totalPowerWeightAtEpoch',
    'poolWeightAtEpoch', 'poolActiveStakeAtEpoch', 'totalPoolPointsByEpoch', 'sellerPointsByEpoch',
  ])('reports a proven wash trader apart from the complete reads when its %s call fails', async (method) => {
    const client = new TrustSignalsClient(fakeProvider(true, new Set([method])).provider, addresses);
    const { signals, unregistered, washOnly } = await client.readWithMisses([SELLER_A, SELLER_B]);
    expect([signals.size, unregistered.size]).toEqual([0, 0]);
    expect([...washOnly ?? []]).toEqual([[SELLER_B, method === 'provenWashShareBps' ? {} : { washShareBps: 4_000 }]]);
    // The plain read has complete reads only.
    expect((await client.read([SELLER_B])).size).toBe(0);
  });

  it('reports a proven wash trader and the agent ids when the second round trip fails as a whole', async () => {
    const { provider, calls } = fakeProvider(true);
    const client = new TrustSignalsClient(provider, addresses);
    const failSecond = () => { const answer = calls.getMockImplementation()!; calls.mockImplementationOnce(answer).mockRejectedValueOnce(new Error('HTTP 429')); };
    failSecond();
    const { signals, washOnly } = await client.readWithMisses([SELLER_A, SELLER_B]);
    expect(signals.size).toBe(0);
    expect([...washOnly ?? []]).toEqual([[SELLER_B, { washShareBps: 4_000 }]]);
    failSecond();
    expect(await client.readWithMisses([SELLER_A])).toEqual({ signals: new Map(), unregistered: new Set(), agentIds: new Map([[SELLER_A, 7]]) });
    // Nothing is apart from a complete read, or without a confirmed verdict.
    expect('washOnly' in await client.readWithMisses([SELLER_A, SELLER_B, SELLER_C, SELLER_D])).toBe(false);
  });

  it('leaves out only the seller whose own call fails, and keeps the others of the batch complete', async () => {
    const statsOfAgent8 = (name: string, data: string) => name === 'getAgentStats' && BigInt(`0x${data.slice(10)}`) === 8n;
    const client = new TrustSignalsClient(fakeProvider(true, new Set(), statsOfAgent8).provider, addresses);
    const { signals, unregistered, washOnly } = await client.readWithMisses([SELLER_A, SELLER_B]);
    expect([...signals]).toEqual([[SELLER_A, {
      agentId: 7, channelCount: 120, ghostCount: 3, totalVolumeUsdcMicros: 9_000_000_000, lastSettledAtSec: 1_700_000_000,
      usageEpoch: 22, usageShareBps: 2_500, usageLastEpochUsdcMicros: 90_000_000,
      poolStakeAnts: 12.5, poolPowerShareBps: 2_500, washFlagged: false, washShareBps: 0,
    }]]);
    expect(unregistered.size).toBe(0);
    expect([...washOnly ?? []]).toEqual([[SELLER_B, { washShareBps: 4_000 }]]);
  });

  it('reports a seller without an agent id when the second round trip fails for the others', async () => {
    const { provider, calls } = fakeProvider(true);
    calls.mockImplementationOnce(calls.getMockImplementation()!).mockRejectedValueOnce(new Error('HTTP 429'));
    const read = await new TrustSignalsClient(provider, addresses).readWithMisses([SELLER_A, SELLER_C]);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(read).toEqual({ signals: new Map(), unregistered: new Set([SELLER_C]), agentIds: new Map([[SELLER_A, 7]]) });
  });

  it.each([
    ['its agent id call failed', SELLER_B, 'getAgentId', { washShareBps: 4_000 }],
    ['its wash share call failed', SELLER_B, 'provenWashShareBps', {}],
    ['it has no agent id', SELLER_D, '', undefined],
  ] as const)('keeps a confirmed wash verdict when the second round trip fails for another seller and %s', async (_, flagged, method, washOnly) => {
    const { provider, calls } = fakeProvider(true, new Set(), (name, data) => name === method && data.includes(flagged.slice(2)));
    const answer = calls.getMockImplementation()!;
    calls.mockImplementationOnce(answer).mockRejectedValueOnce(new Error('HTTP 429'));
    const read = await new TrustSignalsClient(provider, addresses).readWithMisses([flagged, SELLER_A]);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(read.signals.has(SELLER_A)).toBe(false);
    if (washOnly) expect([...read.washOnly ?? []]).toEqual([[flagged, washOnly]]);
    else expect(read.signals.get(flagged)).toEqual({ agentId: 0, washFlagged: true, washShareBps: 0 });
  });

  it('still answers for sellers without an agent id when the epoch call fails', async () => {
    const client = new TrustSignalsClient(fakeProvider(true, new Set(['currentEpoch'])).provider, addresses);
    const { signals, unregistered } = await client.readWithMisses([SELLER_A, SELLER_C, SELLER_D]);
    expect([...signals.keys()]).toEqual([SELLER_D]);
    expect([...unregistered]).toEqual([SELLER_C]);
  });

  it('falls back to individual calls on chains without Multicall3', async () => {
    const { provider, calls } = fakeProvider(false);
    const signals = await new TrustSignalsClient(provider, addresses).read([SELLER_A]);
    expect(signals.get(SELLER_A)?.usageShareBps).toBe(2_500);
    expect(calls.mock.calls.length).toBeGreaterThan(2);
  });
});
