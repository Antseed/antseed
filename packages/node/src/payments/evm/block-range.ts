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
  /**
   * Reads the current head block, for an `openEnded` scan. The head moves on
   * during a long scan, so the final `'latest'` window can span more blocks than
   * the RPC allows; the scan then extends `toBlock` to this head and pages the
   * new blocks too. Without it, such a scan ends at the `toBlock` it was given.
   */
  resolveLatestBlock?: () => Promise<number>;
  /**
   * Maximum number of windows in flight at once after the first window calibrates
   * the RPC's accepted width (default 1 = sequential). Results are still passed to
   * `onChunk` / concatenated in strict ascending block order.
   */
  concurrency?: number;
  /** Initial backoff in ms when an RPC rate-limits a log query (default 500; 0 disables delay in tests). */
  rateLimitBaseDelayMs?: number;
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
 * Whether `error` is a transient RPC rate limit (HTTP 429, "rate limit exceeded",
 * "too many requests") rather than a block-range refusal. Rate limits must back off
 * and retry the same window instead of shrinking the window down to 1 block.
 */
export function isLogRateLimitError(error: unknown): boolean {
  const { text, codes } = rpcErrorParts(error);
  if (RANGE_LIMIT_TEXT.test(text)) return false;
  if (RATE_LIMIT_TEXT.test(text)) return true;
  return codes.includes(429);
}

/**
 * Whether `error` is an RPC refusing a log query as too wide: too many blocks,
 * too many results, or a response too large. Only these are retried narrower;
 * any other error ends the scan.
 */
export function isLogRangeLimitError(error: unknown): boolean {
  const { text, codes } = rpcErrorParts(error);
  if (RANGE_LIMIT_TEXT.test(text)) return true;
  if (RATE_LIMIT_TEXT.test(text) || codes.includes(429)) return false;
  // -32602 is "invalid params" in general and -32005 "limit exceeded": a
  // log query's params are only its range and filter, so either names the range
  // when it is not a rate-limit error.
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

const RATE_LIMIT_TEXT = /rate limit|too many requests|request limit reached|http error 429|\bstatus(?: code)?\s*429\b/i;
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

/** How often one open-ended scan re-reads the head, so a fast chain cannot keep it going forever. */
const MAX_HEAD_REFRESHES = 5;

/** The current head, or undefined when the caller gave no resolver or it failed. */
async function readHead(options: BlockRangeOptions): Promise<number | undefined> {
  try {
    const head = await options.resolveLatestBlock?.();
    return head !== undefined && Number.isSafeInteger(head) ? head : undefined;
  } catch {
    return undefined;
  }
}

const MAX_RATE_LIMIT_RETRIES = 5;
const DEFAULT_RATE_LIMIT_BASE_DELAY_MS = 500;

async function queryWithRateLimitRetry<T>(
  query: (fromBlock: number, toBlock: number | 'latest') => Promise<readonly T[]>,
  fromBlock: number,
  toBlock: number | 'latest',
  baseDelayMs: number,
): Promise<readonly T[]> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await query(fromBlock, toBlock);
    } catch (error) {
      if (!isLogRateLimitError(error) || attempt >= MAX_RATE_LIMIT_RETRIES) throw error;
      const delayMs = baseDelayMs * (2 ** attempt);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * Stream `query` over `[fromBlock, toBlock]` in ascending windows of at most
 * `chunkBlocks` blocks, passing each window's results to `onChunk` without
 * retaining earlier windows in memory. A window the RPC refuses as too wide
 * (`isLogRangeLimitError`) is retried narrower, at the RPC's named limit or
 * half the width, down to a single block; later windows keep the narrower width.
 * When `concurrency > 1`, the first window calibrates `width` sequentially and
 * subsequent waves run up to `concurrency` windows in flight while still
 * delivering `onChunk` strictly in ascending block order. Any other error, or a
 * one-block window refused, is thrown.
 *
 * With `openEnded`, a refused final `'latest'` window may be too wide only
 * because the head moved on: the scan re-reads the head (`resolveLatestBlock`)
 * and pages up to it. When it cannot, it narrows as usual, and a refused
 * one-block `'latest'` window is asked again up to the known last block, so
 * head drift never fails the scan.
 */
export async function forEachBlockChunk<T>(
  fromBlock: number,
  toBlock: number,
  query: (fromBlock: number, toBlock: number | 'latest') => Promise<readonly T[]>,
  onChunk: (found: readonly T[], fromBlock: number, toBlock: number | 'latest') => void | Promise<void>,
  options: BlockRangeOptions = {},
): Promise<void> {
  const chunkBlocks = options.chunkBlocks ?? DEFAULT_LOG_QUERY_CHUNK_BLOCKS;
  const concurrency = options.concurrency ?? 1;
  const rateLimitBaseDelayMs = options.rateLimitBaseDelayMs ?? DEFAULT_RATE_LIMIT_BASE_DELAY_MS;
  assertBlockNumber(fromBlock, 'fromBlock');
  assertBlockNumber(toBlock, 'toBlock');
  if (!Number.isSafeInteger(chunkBlocks) || chunkBlocks < 1) {
    throw new Error(`chunkBlocks must be a positive integer, got ${chunkBlocks}`);
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error(`concurrency must be a positive integer, got ${concurrency}`);
  }
  if (fromBlock > toBlock) {
    // A head snapshot below the floor may simply be stale; let the node decide.
    if (!options.openEnded) return;
    let found: readonly T[];
    try {
      found = await queryWithRateLimitRetry(query, fromBlock, 'latest', rateLimitBaseDelayMs);
    } catch (error) {
      // Too wide for one query, or no block there yet: page up to the real head, if it can be read.
      const head = isLogRangeLimitError(error) ? await readHead(options) : undefined;
      if (head === undefined) throw error;
      if (head >= fromBlock) await forEachBlockChunk(fromBlock, head, query, onChunk, options);
      return;
    }
    await onChunk(found, fromBlock, 'latest');
    return;
  }
  let width = chunkBlocks;
  let calibrated = false;
  let lastBlock = toBlock;
  let openEnded = options.openEnded ?? false;
  let headRefreshes = 0;
  for (let start = fromBlock; start <= lastBlock;) {
    const waveSize = calibrated ? concurrency : 1;
    const wave: Array<{ start: number; end: number; endTag: number | 'latest' }> = [];
    for (let cursor = start; cursor <= lastBlock && wave.length < waveSize;) {
      const end = Math.min(cursor + width - 1, lastBlock);
      const endTag: number | 'latest' = end === lastBlock && openEnded ? 'latest' : end;
      wave.push({ start: cursor, end, endTag });
      cursor = end + 1;
    }
    const settled = await Promise.allSettled(wave.map((w) => queryWithRateLimitRetry(query, w.start, w.endTag, rateLimitBaseDelayMs)));
    for (let i = 0; i < wave.length; i += 1) {
      const w = wave[i]!;
      const outcome = settled[i]!;
      if (outcome.status === 'fulfilled') {
        calibrated = true;
        await onChunk(outcome.value, w.start, w.endTag);
        start = w.end + 1;
        continue;
      }
      let span = w.end - w.start + 1;
      if (w.endTag === 'latest' && isLogRangeLimitError(outcome.reason)) {
        if (headRefreshes < MAX_HEAD_REFRESHES) {
          headRefreshes += 1;
          const head = await readHead(options);
          if (head !== undefined && head > lastBlock) {
            lastBlock = head;
            span = head - w.start + 1;
          }
        }
        if (span === 1) {
          // Only blocks past `lastBlock` can make this window too wide: stop at `lastBlock`.
          openEnded = false;
          break;
        }
      }
      const narrower = narrowerWindow(outcome.reason, span);
      if (narrower === null) throw outcome.reason;
      width = Math.min(width, narrower);
      break;
    }
  }
}

/**
 * Run `query` over `[fromBlock, toBlock]` in windows of at most `chunkBlocks`
 * blocks and concatenate the results in block order. A window the RPC refuses
 * as too wide (`isLogRangeLimitError`) is retried narrower, at the RPC's named
 * limit or half the width, down to a single block; later windows keep the
 * narrower width. Any other error, or a one-block window refused, is thrown.
 * `openEnded` scans handle a moving head as `forEachBlockChunk` does.
 */
export async function queryInBlockChunks<T>(
  fromBlock: number,
  toBlock: number,
  query: (fromBlock: number, toBlock: number | 'latest') => Promise<readonly T[]>,
  options: BlockRangeOptions = {},
): Promise<T[]> {
  const results: T[] = [];
  await forEachBlockChunk(
    fromBlock,
    toBlock,
    query,
    (found) => {
      results.push(...found);
    },
    options,
  );
  return results;
}

function assertBlockNumber(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer block number, got ${value}`);
  }
}
