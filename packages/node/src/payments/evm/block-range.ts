/**
 * Block-range paging for `eth_getLogs`-style queries. Public RPCs on Base cap
 * the range a single log query may span, so a scan from a contract's
 * deployment block to head is split into inclusive windows. Their caps
 * differ (1,000 blocks on one, 50,000 on another, a result count on a third),
 * so a window the RPC refuses as too wide is retried narrower, and the scan
 * keeps the narrower width for its remaining windows.
 */

export const DEFAULT_LOG_QUERY_CHUNK_BLOCKS = 10_000;

export interface BlockRangeOptions {
  /** Maximum number of blocks covered by one query (inclusive window). */
  chunkBlocks?: number;
  /**
   * Pass `'latest'` as the upper bound of the final window instead of
   * `toBlock`. Use when `toBlock` is a head snapshot: provider block-number
   * reads can be cached and lag a just-mined block, while the `'latest'` tag
   * is resolved by the node at query time.
   */
  openEnded?: boolean;
}

/**
 * Resolve the lower bound of an event scan: an explicit `fromBlock` wins,
 * otherwise the contract's known deployment block. Scanning from genesis is
 * never implied — callers without either must pass a block explicitly.
 */
export function resolveScanFromBlock(
  fromBlock: number | undefined,
  deploymentBlock: number | undefined,
  label = 'contract',
): number {
  const resolved = fromBlock ?? deploymentBlock;
  if (resolved === undefined) {
    throw new Error(`${label} deployment block is unknown; pass an explicit fromBlock to query events`);
  }
  assertBlockNumber(resolved, 'fromBlock');
  return resolved;
}

/**
 * Whether `error` is an RPC refusing a log query as too wide: too many blocks,
 * too many results, or a response too large. Only these are retried narrower;
 * any other error ends the scan.
 */
export function isLogRangeLimitError(error: unknown): boolean {
  const { text, codes } = rpcErrorParts(error);
  if (RANGE_LIMIT_TEXT.test(text)) return true;
  // -32602 is "invalid params" in general and -32005 "limit exceeded": a
  // log query's params are only its range and filter, so either names the range.
  return codes.some((code) => code === -32602 || code === -32005);
}

/**
 * The widest window the RPC's message names (for example `maximum 1000 blocks`),
 * or undefined when it names none.
 */
export function logRangeLimitHint(error: unknown): number | undefined {
  const { text } = rpcErrorParts(error);
  for (const pattern of RANGE_HINTS) {
    const match = pattern.exec(text);
    if (!match?.[1]) continue;
    const value = Number(match[1].replace(/,/g, '')) * (match[2] ? 1_000 : 1);
    if (Number.isSafeInteger(value) && value >= 1) return value;
  }
  return undefined;
}

const RANGE_LIMIT_TEXT = /block range|range (?:is )?too (?:large|wide|big)|max(?:imum)?[^.;]{0,40}\bblocks?\b|exceed[^.;]{0,40}\brange|too many (?:results|logs|blocks)|limited to (?:a )?[\d,]+k?(?:[- ]block)? range|\branges? over [\d,]+ blocks|query returned more than|log response size exceeded|response size (?:is )?(?:too large|exceeded)/i;
const RANGE_HINTS: readonly RegExp[] = [
  /maximum(?: of)? ([\d,]+)()\s*blocks?/i,
  /up to (?:a )?([\d,]+)(k)?[- ]block range/i,
  /limited to (?:a )?([\d,]+)(k)?(?:[- ]block)? range/i,
  /block range (?:is )?(?:limited to|of|exceeds?(?: the)?(?: max(?:imum)?)?(?: of)?) ([\d,]+)()/i,
];

/** The messages and numeric codes of an RPC error and the errors it wraps (ethers nests them). */
function rpcErrorParts(error: unknown): { text: string; codes: number[] } {
  const texts: string[] = [];
  const codes: number[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4 || value === null || value === undefined || seen.has(value)) return;
    if (typeof value === 'string') {
      texts.push(value);
      return;
    }
    if (typeof value !== 'object') return;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of ['message', 'shortMessage', 'details', 'body']) {
      if (typeof record[key] === 'string') texts.push(record[key] as string);
    }
    if (typeof record.code === 'number') codes.push(record.code);
    for (const key of ['error', 'info', 'cause', 'data']) visit(record[key], depth + 1);
  };
  visit(error, 0);
  return { text: texts.join('\n'), codes };
}

/**
 * The width to retry a refused `width`-block window with: the RPC's own limit
 * when it names a narrower one, otherwise half. Null when the error is not a
 * range limit or the window is one block already.
 */
function narrowerWindow(error: unknown, width: number): number | null {
  if (width <= 1 || !isLogRangeLimitError(error)) return null;
  const hint = logRangeLimitHint(error);
  return hint !== undefined && hint < width ? hint : Math.max(1, Math.floor(width / 2));
}

/**
 * Run `query` over `[fromBlock, toBlock]` in sequential windows of at most
 * `chunkBlocks` blocks and concatenate the results in block order. A window
 * the RPC refuses as too wide (`isLogRangeLimitError`) is retried narrower, at
 * the RPC's named limit or half the width, down to a single block; later
 * windows keep the narrower width. Any other error, or a one-block window
 * refused, is thrown.
 */
export async function queryInBlockChunks<T>(
  fromBlock: number,
  toBlock: number,
  query: (fromBlock: number, toBlock: number | 'latest') => Promise<readonly T[]>,
  options: BlockRangeOptions = {},
): Promise<T[]> {
  const chunkBlocks = options.chunkBlocks ?? DEFAULT_LOG_QUERY_CHUNK_BLOCKS;
  assertBlockNumber(fromBlock, 'fromBlock');
  assertBlockNumber(toBlock, 'toBlock');
  if (!Number.isSafeInteger(chunkBlocks) || chunkBlocks < 1) {
    throw new Error(`chunkBlocks must be a positive integer, got ${chunkBlocks}`);
  }
  const results: T[] = [];
  if (fromBlock > toBlock) {
    // A head snapshot below the floor may simply be stale; let the node decide.
    return options.openEnded ? [...await query(fromBlock, 'latest')] : results;
  }
  let width = chunkBlocks;
  for (let start = fromBlock; start <= toBlock;) {
    const end = Math.min(start + width - 1, toBlock);
    const isLast = end === toBlock;
    let found: readonly T[];
    try {
      found = await query(start, isLast && options.openEnded ? 'latest' : end);
    } catch (error) {
      const narrower = narrowerWindow(error, end - start + 1);
      if (narrower === null) throw error;
      width = narrower;
      continue;
    }
    results.push(...found);
    start = end + 1;
  }
  return results;
}

function assertBlockNumber(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer block number, got ${value}`);
  }
}
