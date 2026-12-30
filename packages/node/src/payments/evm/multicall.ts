import { Contract, Interface, isError, type AbstractProvider } from 'ethers';

/** Canonical Multicall3 deployment (same address on Base, Base Sepolia, and most EVM chains). */
export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';

/** Multicall3 `aggregate3`: each call may fail on its own (`allowFailure`) without reverting the batch. */
export const MULTICALL3_AGGREGATE3 = 'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)';
const MULTICALL3_ABI = [MULTICALL3_AGGREGATE3] as const;

export interface MulticallRequest {
  target: string;
  iface: Interface;
  method: string;
  args?: unknown[];
}

function batchCapacityError(error: unknown): boolean {
  // ethers says only "missing revert data" for an RPC's own error on an eth_call, and keeps that error in `info`.
  const info = (error as { info?: { error?: { message?: unknown }; responseStatus?: unknown } } | null)?.info;
  const message = [error instanceof Error ? error.message : error, info?.error?.message, info?.responseStatus && `HTTP ${info.responseStatus}`].join('\n');
  return /out of gas|gas required exceeds allowance|exceeds (?:the )?(?:block )?gas limit|(?:request|response|payload|batch|content|body|entity)(?: size)? (?:is )?too large|(?:request|response|payload|batch) size (?:limit|exceeded)|(?:HTTP|server response) 413\b/i.test(message);
}

function contractRevert(error: unknown): boolean {
  return isError(error, 'CALL_EXCEPTION') && error.data !== null && error.data !== undefined;
}

/**
 * Batch many read calls into a few `eth_call`s via Multicall3 (`allowFailure`
 * per call: a reverting read yields `null` instead of failing the batch).
 * Falls back to individual calls when the chain has no Multicall3.
 */
export async function multicallRead(
  provider: AbstractProvider,
  requests: MulticallRequest[],
  options: { chunkSize?: number; concurrency?: number; address?: string; blockTag?: number | string; /** Skip the `eth_getCode` probe; the caller knows Multicall3 is deployed. */ assumeDeployed?: boolean; /** A chunk was refused as too large, so its calls may be answered at different blocks. */ onSplit?: () => void } = {},
): Promise<Array<unknown[] | null>> {
  if (requests.length === 0) return [];
  const chunkSize = options.chunkSize ?? 80;
  const concurrency = options.concurrency ?? 4;
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || !Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error('Multicall chunkSize and concurrency must be positive integers');
  }
  const multicall = new Contract(options.address ?? MULTICALL3_ADDRESS, MULTICALL3_ABI, provider);
  const results: Array<unknown[] | null> = new Array(requests.length).fill(null);
  const code = options.assumeDeployed ? '0x1' : await provider.getCode(options.address ?? MULTICALL3_ADDRESS, options.blockTag);
  let stopped = false;
  const parallel = async (offsets: number[], read: (offset: number) => Promise<void>): Promise<void> => {
    await Promise.all(Array.from({ length: Math.min(concurrency, offsets.length) }, async () => {
      for (let next = offsets.shift(); next !== undefined && !stopped; next = offsets.shift()) {
        try {
          await read(next);
        } catch (error) {
          stopped = true;
          throw error;
        }
      }
    }));
  };
  if (code === '0x') {
    await parallel(requests.map((_, index) => index), async (index) => {
      const request = requests[index]!;
      let data: string;
      try {
        data = await provider.call({ to: request.target, data: request.iface.encodeFunctionData(request.method, request.args ?? []), ...(options.blockTag !== undefined ? { blockTag: options.blockTag } : {}) });
      } catch (error) {
        if (!contractRevert(error)) throw error;
        return;
      }
      try {
        results[index] = [...request.iface.decodeFunctionResult(request.method, data)];
      } catch {
        results[index] = null;
      }
    });
    return results;
  }
  const overrides = options.blockTag !== undefined ? { blockTag: options.blockTag } : {};
  const run = async (offset: number, size: number): Promise<void> => {
    const chunk = requests.slice(offset, offset + size);
    if (chunk.length === 0 || stopped) return;
    const calls = chunk.map((request) => ({ target: request.target, allowFailure: true, callData: request.iface.encodeFunctionData(request.method, request.args ?? []) }));
    let returned: Array<{ success: boolean; returnData: string }>;
    try {
      returned = await multicall.getFunction('aggregate3').staticCall(calls, overrides) as Array<{ success: boolean; returnData: string }>;
    } catch (error) {
      // A single call cannot be split: `null` would read as its revert.
      if (!batchCapacityError(error) || chunk.length === 1) throw error;
      options.onSplit?.();
      const half = Math.ceil(chunk.length / 2);
      await run(offset, half);
      await run(offset + half, chunk.length - half);
      return;
    }
    returned.forEach((entry, index) => {
      const request = chunk[index]!;
      if (!entry.success || entry.returnData === '0x') return;
      try {
        results[offset + index] = [...request.iface.decodeFunctionResult(request.method, entry.returnData)];
      } catch {
        results[offset + index] = null;
      }
    });
  };
  const offsets = Array.from({ length: Math.ceil(requests.length / chunkSize) }, (_, index) => index * chunkSize);
  await parallel(offsets, offset => run(offset, chunkSize));
  return results;
}

/**
 * A `multicallRead` bound to `provider` that probes for Multicall3 once
 * instead of on every call (a failed probe is retried on the next read).
 * Without Multicall3 it reads each call on its own, and any failure, revert
 * or RPC error, yields `null` for that call.
 */
export function createCachedMulticallReader(
  provider: AbstractProvider,
): (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>> {
  let deployed: Promise<boolean> | undefined;
  return async (requests) => {
    if (requests.length === 0) return [];
    deployed ??= provider.getCode(MULTICALL3_ADDRESS).then(
      (code) => code !== '0x',
      () => {
        deployed = undefined;
        return false;
      },
    );
    if (await deployed) return multicallRead(provider, requests, { assumeDeployed: true });
    return Promise.all(requests.map(async (request) => {
      try {
        const data = await provider.call({ to: request.target, data: request.iface.encodeFunctionData(request.method, request.args ?? []) });
        return [...request.iface.decodeFunctionResult(request.method, data)];
      } catch {
        return null;
      }
    }));
  };
}
