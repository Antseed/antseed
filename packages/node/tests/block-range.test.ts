import { describe, expect, it, vi } from 'vitest';
import { JsonRpcProvider } from 'ethers';
import {
  DEFAULT_LOG_QUERY_CHUNK_BLOCKS,
  forEachBlockChunk,
  isLogRangeLimitError,
  isLogRateLimitError,
  logRangeLimitHint,
  queryInBlockChunks,
} from '../src/payments/evm/block-range.js';

/** The refusal a keyless Base RPC sends for an `eth_getLogs` range above 1,000 blocks, verbatim. */
const TENDERLY_REFUSAL = { code: -32602, message: 'Block range too large: maximum 1000 blocks without an access key' };

/**
 * An `eth_getLogs` that answers like a keyless Base RPC behind ethers: a range wider than `maxBlocks` throws the error
 * ethers' JsonRpcProvider makes of the refusal above (built by ethers itself, offline), any other returns one entry per
 * block in it whose number is a multiple of `every`.
 */
function rangeLimitedGetLogs(maxBlocks: number, every: number) {
  const provider = new JsonRpcProvider('http://127.0.0.1:1', 8453, { staticNetwork: true });
  const ranges: Array<[number, number]> = [];
  const getLogs = async (from: number, to: number | 'latest') => {
    const end = to === 'latest' ? from : to;
    ranges.push([from, end]);
    if (end - from + 1 > maxBlocks) {
      const payload = { method: 'eth_getLogs', params: [{ fromBlock: `0x${from.toString(16)}`, toBlock: `0x${end.toString(16)}` }], id: ranges.length, jsonrpc: '2.0' as const };
      throw provider.getRpcError(payload, { id: payload.id, error: TENDERLY_REFUSAL });
    }
    const blocks: number[] = [];
    for (let block = from; block <= end; block += 1) if (block % every === 0) blocks.push(block);
    return blocks;
  };
  return { getLogs, ranges, provider };
}

describe('log scans against a range-limited RPC', () => {
  it("narrows a 10,000-block default window to the RPC's 1,000 on its exact refusal and keeps every log in block order", async () => {
    const rpc = rangeLimitedGetLogs(1_000, 250);
    try {
      const blocks = await queryInBlockChunks(100_000, 124_999, rpc.getLogs);
      const expected: number[] = [];
      for (let block = 100_000; block <= 124_999; block += 250) expected.push(block);
      expect(blocks).toEqual(expected);
      // One refused 10,000-block window, then 1,000-block windows to the end: the narrower width is kept.
      expect(rpc.ranges[0]).toEqual([100_000, 109_999]);
      expect(rpc.ranges.slice(1).every(([from, to]) => to - from + 1 <= 1_000)).toBe(true);
      expect(rpc.ranges.length).toBe(1 + 25);
      expect(DEFAULT_LOG_QUERY_CHUNK_BLOCKS).toBe(10_000);
    } finally {
      rpc.provider.destroy();
    }
  });

  it('halves when the refusal names no limit, down to the width the RPC accepts', async () => {
    const seen: Array<[number, number | 'latest']> = [];
    const query = vi.fn(async (from: number, to: number | 'latest') => {
      seen.push([from, to]);
      if (typeof to === 'number' && to - from + 1 > 300) throw Object.assign(new Error('query returned more than 10000 results'), { code: -32005 });
      return [`${from}-${to}`];
    });
    await expect(queryInBlockChunks(0, 1_999, query, { chunkBlocks: 2_000 })).resolves.toEqual([
      '0-249', '250-499', '500-749', '750-999', '1000-1249', '1250-1499', '1500-1749', '1750-1999',
    ]);
    // 2,000, 1,000, 500 refused; 250 accepted and kept.
    expect(seen.slice(0, 4)).toEqual([[0, 1_999], [0, 999], [0, 499], [0, 249]]);
  });

  it('narrows the open-ended last window too, and asks for latest only in the last one', async () => {
    const query = vi.fn(async (from: number, to: number | 'latest') => {
      if (to === 'latest' && from < 15_000) throw new Error('Block range too large: maximum 1000 blocks without an access key');
      return [`${from}-${to}`];
    });
    const out = await queryInBlockChunks(10_000, 15_999, query, { openEnded: true });
    expect(out.slice(0, 2)).toEqual(['10000-10999', '11000-11999']);
    expect(out.at(-1)).toBe('15000-latest');
  });

  it('throws any other error at once, and a range refusal of a single block', async () => {
    const other = vi.fn(async () => { throw new Error('missing revert data'); });
    await expect(queryInBlockChunks(0, 50_000, other)).rejects.toThrow('missing revert data');
    expect(other).toHaveBeenCalledTimes(1);
    const always = vi.fn(async () => { throw new Error('Block range too large: maximum 1000 blocks'); });
    await expect(queryInBlockChunks(5, 5_000, always)).rejects.toThrow(/Block range too large/);
    // 4,996 → 1,000 → 500 → … → 1, then the one-block window's refusal is thrown.
    expect(always.mock.calls.at(-1)).toEqual([5, 5]);
    expect(always.mock.calls.length).toBeLessThan(15);
  });
  it('streams chunks with bounded concurrency in strict ascending block order and shrinks mid-wave without skipping blocks', async () => {
    const emitted: Array<[number, number]> = [];
    let maxInFlight = 0;
    let inFlight = 0;
    const query = async (from: number, to: number | 'latest') => {
      const end = to === 'latest' ? from : to;
      const span = end - from + 1;
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 1));
      inFlight -= 1;
      // Initial cap 1,000, then tighter 500 cap on blocks >= 2,500 (e.g. dense logs).
      if (span > 1_000) throw new Error('Block range too large: maximum 1000 blocks');
      if (end >= 2_500 && span > 500) throw new Error('query returned more than 10000 results');
      return [`${from}-${end}`];
    };
    const seen: string[] = [];
    await forEachBlockChunk(
      0,
      3_999,
      query,
      (chunk, from, to) => {
        emitted.push([from, to as number]);
        seen.push(...chunk);
      },
      { chunkBlocks: 10_000, concurrency: 3 },
    );
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    // Strict contiguous ascending coverage of [0, 3999] with zero gaps or duplicates.
    expect(emitted[0]![0]).toBe(0);
    expect(emitted.at(-1)![1]).toBe(3_999);
    for (let i = 1; i < emitted.length; i += 1) {
      expect(emitted[i]![0]).toBe(emitted[i - 1]![1] + 1);
    }
    expect(seen.length).toBe(emitted.length);
  });
});

describe('range-limit errors', () => {
  it('recognizes the refusals public RPCs send, wrapped or not', () => {
    const wrapped = Object.assign(new Error('could not coalesce error'), { error: TENDERLY_REFUSAL, info: { error: TENDERLY_REFUSAL } });
    expect(isLogRangeLimitError(wrapped)).toBe(true);
    expect(logRangeLimitHint(wrapped)).toBe(1_000);
    const dataRefusal = Object.assign(new Error('could not coalesce error'), {
      error: { code: -32602, message: 'invalid params', data: 'Block range too large: maximum 1000 blocks without an access key. Try [0x1, 0x3e8].' },
    });
    expect(isLogRangeLimitError(dataRefusal)).toBe(true);
    expect(logRangeLimitHint(dataRefusal)).toBe(1_000);
    expect(isLogRangeLimitError({ code: -32005, message: 'limit exceeded' })).toBe(true);
    expect(isLogRangeLimitError(new Error('eth_getLogs is limited to a 10,000 range'))).toBe(true);
    expect(logRangeLimitHint(new Error('eth_getLogs is limited to a 10,000 range'))).toBe(10_000);
    expect(logRangeLimitHint(new Error('Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range'))).toBe(2_000);
    expect(isLogRangeLimitError(new Error('exceed maximum block range: 50000'))).toBe(true);
    expect(isLogRangeLimitError(new Error('ranges over 10000 blocks are not supported on freetier'))).toBe(true);
    expect(isLogRangeLimitError(new Error('missing revert data'))).toBe(false);
    expect(isLogRangeLimitError(Object.assign(new Error('rate limited'), { code: 429 }))).toBe(false);
    const wrappedRateLimit = Object.assign(new Error('could not coalesce error'), {
      error: { code: -32005, message: 'rate limit exceeded' },
    });
    expect(isLogRangeLimitError(wrappedRateLimit)).toBe(false);
    expect(isLogRateLimitError(wrappedRateLimit)).toBe(true);
  });

  it('retries transient RPC 429 / -32005 rate limits without shrinking the block window', async () => {
    const widths: number[] = [];
    let fails = 2;
    const query = async (from: number, to: number | 'latest') => {
      const end = to === 'latest' ? from : to;
      widths.push(end - from + 1);
      if (fails > 0) {
        fails -= 1;
        throw Object.assign(new Error('HTTP error 429'), { error: { code: -32005, message: 'rate limit exceeded' } });
      }
      return [`${from}-${end}`];
    };
    const out = await queryInBlockChunks(0, 1_999, query, { chunkBlocks: 1_000, rateLimitBaseDelayMs: 0 });
    expect(out).toEqual(['0-999', '1000-1999']);
    expect(widths).toEqual([1_000, 1_000, 1_000, 1_000]);
  });
});
