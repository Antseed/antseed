import { vi } from 'vitest';
import { Interface, type AbstractProvider } from 'ethers';
import { MULTICALL3_ADDRESS, MULTICALL3_AGGREGATE3 } from '../../src/payments/evm/multicall.js';

const MULTICALL_IFACE = new Interface([MULTICALL3_AGGREGATE3]);

/**
 * A chain provider whose contracts answer with `answer`; a call for which it throws fails alone. Without `multicall`,
 * Multicall3 is not deployed. `onBatch` gets the calls of each batch, and fails the whole batch when it throws.
 */
export function fakeMulticallProvider(
  answer: (target: string, data: string) => string,
  { multicall = true, onBatch }: { multicall?: boolean; onBatch?: (calls: readonly string[]) => void } = {},
) {
  const calls = vi.fn(async (tx: { to?: string; data?: string }): Promise<string> => {
    if (tx.to?.toLowerCase() !== MULTICALL3_ADDRESS.toLowerCase()) return answer(tx.to!, tx.data!);
    const [requests] = MULTICALL_IFACE.decodeFunctionData('aggregate3', tx.data!) as unknown as [Array<{ target: string; callData: string }>];
    onBatch?.(requests.map(({ callData }) => callData));
    return MULTICALL_IFACE.encodeFunctionResult('aggregate3', [requests.map(({ target, callData }) => {
      try { return { success: true, returnData: answer(target, callData) }; }
      catch { return { success: false, returnData: '0x' }; }
    })]);
  });
  const provider = { call: calls, getCode: vi.fn(async () => (multicall ? '0x6080' : '0x')), provider: undefined } as unknown as AbstractProvider;
  (provider as unknown as { provider: unknown }).provider = provider;
  return { provider, calls };
}
