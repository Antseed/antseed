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
    case 'isProvenWashTrader': return coder.encode(['bool'], [seller === SELLER_B]);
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

type FailPredicate = (method: string, seller: string | undefined, agentId: bigint | undefined) => boolean;

function matchesFailure(data: string, shouldFail?: FailPredicate): boolean {
  if (!shouldFail) return false;
  const parsed = IFACE.parseTransaction({ data })!;
  const [arg0, arg1] = parsed.args as unknown[];
  const seller = typeof arg0 === 'string' ? arg0.toLowerCase() : typeof arg1 === 'string' ? arg1.toLowerCase() : undefined;
  const agentId = typeof arg0 === 'bigint' && (parsed.name === 'getAgentStats' || parsed.name === 'poolWeightAtEpoch' || parsed.name === 'poolActiveStakeAtEpoch') ? arg0 : undefined;
  return shouldFail(parsed.name, seller, agentId);
}

function fakeProvider(multicall: boolean, shouldFail?: FailPredicate) {
  const calls = vi.fn(async (tx: { to?: string; data?: string }): Promise<string> => {
    if (tx.to?.toLowerCase() === MULTICALL3_ADDRESS.toLowerCase()) {
      const [requests] = MULTICALL_IFACE.decodeFunctionData('aggregate3', tx.data!) as unknown as [Array<{ target: string; callData: string }>];
      const results = requests.map((request) => {
        if (matchesFailure(request.callData, shouldFail)) return { success: false, returnData: '0x' };
        try { return { success: true, returnData: answer(request.target, request.callData) }; }
        catch { return { success: false, returnData: '0x' }; }
      });
      return MULTICALL_IFACE.encodeFunctionResult('aggregate3', [results]);
    }
    if (matchesFailure(tx.data!, shouldFail)) throw new Error('simulated RPC failure');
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

  it('falls back to individual calls on chains without Multicall3', async () => {
    const { provider, calls } = fakeProvider(false);
    const signals = await new TrustSignalsClient(provider, addresses).read([SELLER_A]);
    expect(signals.get(SELLER_A)?.usageShareBps).toBe(2_500);
    expect(calls.mock.calls.length).toBeGreaterThan(2);
  });

  it('omits sellers with incomplete configured on-chain reads from both signals and unregistered', async () => {
    // Failed currentEpoch leaves usage and power unread: skip round 2 and treat
    // registered sellers as failed reads while keeping confirmed unregistered intact.
    const noEpochRpc = fakeProvider(true, (method) => method === 'currentEpoch');
    const noEpoch = await new TrustSignalsClient(noEpochRpc.provider, addresses).readWithMisses([SELLER_A, SELLER_C]);
    expect(noEpochRpc.calls).toHaveBeenCalledTimes(1);
    expect(noEpoch.signals.has(SELLER_A)).toBe(false);
    expect(noEpoch.unregistered.has(SELLER_A)).toBe(false);
    expect(noEpoch.unregistered.has(SELLER_C)).toBe(true);

    const perSellerFailures: Array<{ label: string; shouldFail: FailPredicate }> = [
      { label: 'sellerPointsByEpoch', shouldFail: (method, seller) => method === 'sellerPointsByEpoch' && seller === SELLER_A },
      { label: 'poolWeightAtEpoch', shouldFail: (method, _seller, agentId) => method === 'poolWeightAtEpoch' && agentId === 7n },
      { label: 'isProvenWashTrader', shouldFail: (method, seller) => method === 'isProvenWashTrader' && seller === SELLER_A },
      { label: 'getAgentStats', shouldFail: (method, _seller, agentId) => method === 'getAgentStats' && agentId === 7n },
    ];
    for (const { label, shouldFail } of perSellerFailures) {
      const result = await new TrustSignalsClient(fakeProvider(true, shouldFail).provider, addresses).readWithMisses([SELLER_A, SELLER_B]);
      expect(result.signals.has(SELLER_A), `${label}: omit failed seller from signals`).toBe(false);
      expect(result.unregistered.has(SELLER_A), `${label}: omit failed seller from unregistered`).toBe(false);
      expect(result.signals.has(SELLER_B), `${label}: keep healthy seller`).toBe(true);
    }

    // Even for an unregistered seller (agentId === 0), an unread configured wash-trading
    // verdict must omit the seller from both `signals` and `unregistered`.
    const unregWashFailed = await new TrustSignalsClient(
      fakeProvider(true, (method, seller) => method === 'isProvenWashTrader' && seller === SELLER_C).provider,
      addresses,
    ).readWithMisses([SELLER_A, SELLER_C]);
    expect(unregWashFailed.signals.has(SELLER_C)).toBe(false);
    expect(unregWashFailed.unregistered.has(SELLER_C)).toBe(false);
    expect(unregWashFailed.signals.has(SELLER_A)).toBe(true);

    // Confirmed wash-trading verdict in Round 1 is preserved in `washFlagged` even when
    // currentEpoch or Round 2 fails for that seller.
    const washedNoEpoch = await new TrustSignalsClient(
      fakeProvider(true, (method) => method === 'currentEpoch').provider,
      addresses,
    ).readWithMisses([SELLER_A, SELLER_B]);
    expect(washedNoEpoch.signals.has(SELLER_B)).toBe(false);
    expect(washedNoEpoch.washFlagged.get(SELLER_B)).toEqual({ shareBps: 4_000 });
    expect(washedNoEpoch.washFlagged.has(SELLER_A)).toBe(false);

    const washedPartialStats = await new TrustSignalsClient(
      fakeProvider(true, (method, _seller, agentId) => method === 'getAgentStats' && agentId === 8n).provider,
      addresses,
    ).readWithMisses([SELLER_A, SELLER_B]);
    expect(washedPartialStats.signals.has(SELLER_B)).toBe(false);
    expect(washedPartialStats.unregistered.has(SELLER_B)).toBe(false);
    expect(washedPartialStats.washFlagged.get(SELLER_B)).toEqual({ shareBps: 4_000 });
    expect(washedPartialStats.signals.has(SELLER_A)).toBe(true);

    // Round 2 transport rejection still preserves Round 1 unregistered and washFlagged verdicts
    // while leaving registered sellers omitted from `signals` so callers report RPC failure.
    const { provider: baseProvider, calls: baseCalls } = fakeProvider(true);
    let multicallRound = 0;
    const round2RejectProvider = {
      ...baseProvider,
      call: vi.fn(async (tx: { to?: string; data?: string }) => {
        multicallRound += 1;
        if (multicallRound === 2) throw new Error('RPC 502');
        return baseCalls(tx);
      }),
    } as unknown as AbstractProvider;
    (round2RejectProvider as unknown as { provider: unknown }).provider = round2RejectProvider;
    const round2Failed = await new TrustSignalsClient(round2RejectProvider, addresses).readWithMisses([SELLER_A, SELLER_B, SELLER_C]);
    expect(round2Failed.signals.size).toBe(0);
    expect(round2Failed.unregistered.has(SELLER_C)).toBe(true);
    expect(round2Failed.unregistered.has(SELLER_A)).toBe(false);
    expect(round2Failed.unregistered.has(SELLER_B)).toBe(false);
    expect(round2Failed.washFlagged.get(SELLER_B)).toEqual({ shareBps: 4_000 });
  });
});
