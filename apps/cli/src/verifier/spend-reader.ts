import { access } from 'node:fs/promises'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { SPEND_ATTRIBUTION_DB_FILE } from '../proxy/spend-attribution.js'
import { waitUnlessStopped } from './methods/shared/signed-seller-request.js'
import { sleep } from './utils.js'

/** How long `waitForSpend` waits for a request's spend by default: the buyer signs it right after the answer. */
export const DEFAULT_SPEND_WAIT_TIMEOUT_MS = 10_000
export const SPEND_POLL_INTERVAL_MS = 100
/**
 * The most `seq` IDs of the feed one query reads (`SpendLookup.spendRowsInRange`): a populated feed is read in bounded
 * ranges, with a turn of the event loop between them, so the reader never holds the loop for a whole scan.
 */
export const SPEND_SCAN_ROW_BUDGET = 4_000
/** The most request IDs one range query asks for, well under SQLite's limit of bound parameters. */
export const SPEND_SCAN_REQUEST_IDS = 200

/**
 * The buyer-signed spend of one audit request, read back from the buyer proxy's spend attribution feed
 * (`attributed-spend.db`, written by `SpendAttributionFeed` for requests sent with `x-antseed-attribution-tag`). The
 * billing check compares it with what the signed usage costs at the seller's prices. Read-only, and never fails an
 * audit: without the feed, or for a request it has no spend of, the spend is null and the comparison is skipped.
 */
export interface RequestSpendReader {
  /**
   * The USDC base units (micro-USDC) the buyer signed for `requestId` to `sellerPeerId` as inference: the sum of its
   * spend events with this request ID and seller, no routing purpose and a delivered response (input or output tokens
   * above zero; a headroom or catch-up signature carries none). Polls until such an event is there, `timeoutMs`
   * passes or `signal` fires; null then, or when the feed cannot be read.
   */
  waitForSpend(input: { requestId: string; sellerPeerId: string; timeoutMs?: number; signal?: AbortSignal }): Promise<bigint | null>
  close(): void
}

/** One spend event row as the reader needs it. */
export interface SpendRow {
  amountUsdc: string
  inputTokens: string
  outputTokens: string
  purpose: string | null
}

/** A spend event row of a range read: the row, where it is in the feed, and whose it is. */
export type SpendRangeRow = SpendRow & { seq: number; requestId: string; sellerPeerId: string }

/**
 * Where the reader looks a request's spend events up: by request ID and seller. A lookup with both range reads
 * (`seqBounds`, `spendRowsInRange`) lets every wait of a reader share one bounded poll of the feed
 * (`createRequestSpendReader`); one with `spendRows` only is polled per request.
 */
export interface SpendLookup {
  spendRows(requestId: string, sellerPeerId: string): SpendRow[]
  /** The lowest and highest `seq` of the feed; 0 and 0 when it is empty. */
  seqBounds?: () => { minSeq: number; maxSeq: number }
  /** The rows with `afterSeq < seq <= upToSeq` of any of `requestIds`, in `seq` order, whatever their seller. */
  spendRowsInRange?: (afterSeq: number, upToSeq: number, requestIds: readonly string[]) => SpendRangeRow[]
  close?: () => void
}

/**
 * The tag the verifier attaches to its billing requests (`x-antseed-attribution-tag`) so the buyer records their spend:
 * `verifier-billing-` and the first 16 letters, digits or dashes of the run ID.
 */
export function verifierSpendTag(runId: string): string {
  const id = runId.replace(/[^A-Za-z0-9-]/g, '').slice(0, 16)
  return `verifier-billing-${id || 'run'}`
}

/**
 * Opens the spend feed of the buyer at `dataDir` read-only. Null when the feed file is missing or cannot be opened (an
 * older buyer proxy, or one that cannot write it): the billing check then has no spend to compare.
 */
export async function openRequestSpendReader(input: {
  dataDir: string
  timeoutMs?: number
  sleepFn?: (delayMs: number) => Promise<void>
}): Promise<RequestSpendReader | null> {
  const path = join(input.dataDir, SPEND_ATTRIBUTION_DB_FILE)
  try {
    await access(path)
  } catch {
    return null
  }
  const lookup = openSpendLookup(path)
  return lookup ? createRequestSpendReader(lookup, input.timeoutMs, input.sleepFn) : null
}

/** A read-only lookup over a spend feed file; null when it cannot be opened or holds no spend events table. */
export function openSpendLookup(path: string): SpendLookup | null {
  let db: Database.Database
  try {
    db = new Database(path, { readonly: true, fileMustExist: true })
  } catch {
    return null
  }
  try {
    // Never wait for a lock inside SQLite: a query blocks the event loop while it waits. A locked feed answers busy at
    // once, and the reader tries again after an asynchronous pause within the caller's time (`createRequestSpendReader`).
    db.pragma('busy_timeout = 0')
    const columns = new Set((db.prepare('SELECT name FROM pragma_table_info(?)').all('spend_events') as Array<{ name: string }>).map((column) => column.name))
    const needed = ['seq', 'request_id', 'seller_peer_id', 'amount_usdc', 'input_tokens', 'output_tokens']
    if (!needed.every((column) => columns.has(column))) {
      db.close()
      return null
    }
    // A feed from before routing purchases has no purpose column: all its spend was inference.
    const purpose = columns.has('purpose') ? 'purpose' : 'NULL'
    const select = db.prepare(`
      SELECT amount_usdc AS amountUsdc, input_tokens AS inputTokens, output_tokens AS outputTokens, ${purpose} AS purpose
      FROM spend_events WHERE request_id = ? AND seller_peer_id = ? ORDER BY seq
    `)
    // Two single-aggregate subqueries so SQLite answers each with a primary-key lookup instead of scanning an index.
    const bounds = db.prepare(SPEND_SEQ_BOUNDS_SQL)
    // One statement per count of request IDs: a range of the integer primary key, so a read costs at most its range.
    const ranged = new Map<number, Database.Statement>()
    const rangeOf = (ids: number): Database.Statement => {
      let statement = ranged.get(ids)
      if (!statement) {
        statement = db.prepare(`
          SELECT seq, request_id AS requestId, seller_peer_id AS sellerPeerId, amount_usdc AS amountUsdc,
            input_tokens AS inputTokens, output_tokens AS outputTokens, ${purpose} AS purpose
          FROM spend_events WHERE seq > ? AND seq <= ? AND request_id IN (${new Array(ids).fill('?').join(', ')}) ORDER BY seq
        `)
        ranged.set(ids, statement)
      }
      return statement
    }
    return {
      spendRows(requestId, sellerPeerId) {
        if (!db.open) return []
        return select.all(requestId, sellerPeerId) as SpendRow[]
      },
      seqBounds() {
        if (!db.open) return { minSeq: 0, maxSeq: 0 }
        return bounds.get() as { minSeq: number; maxSeq: number }
      },
      spendRowsInRange(afterSeq, upToSeq, requestIds) {
        if (!db.open || requestIds.length === 0 || upToSeq <= afterSeq) return []
        const rows: SpendRangeRow[] = []
        for (let start = 0; start < requestIds.length; start += SPEND_SCAN_REQUEST_IDS) {
          const ids = requestIds.slice(start, start + SPEND_SCAN_REQUEST_IDS)
          rows.push(...(rangeOf(ids.length).all(afterSeq, upToSeq, ...ids) as SpendRangeRow[]))
        }
        return requestIds.length > SPEND_SCAN_REQUEST_IDS ? rows.sort((left, right) => left.seq - right.seq) : rows
      },
      close() {
        if (db.open) db.close()
      },
    }
  } catch {
    if (db.open) db.close()
    return null
  }
}

/**
 * The inference spend of one request's rows: the sum of the amounts of rows without a purpose and with input or output
 * tokens above zero; null when there is none. A row whose amount or counts are not whole non-negative numbers makes
 * the spend unreadable (null): it is never guessed.
 */
export function inferenceSpendOf(rows: readonly SpendRow[]): bigint | null {
  let total = 0n
  let found = false
  for (const row of rows) {
    if (row.purpose !== null && row.purpose !== undefined) continue
    const amount = wholeBigInt(row.amountUsdc)
    const input = wholeBigInt(row.inputTokens)
    const output = wholeBigInt(row.outputTokens)
    if (amount === null || input === null || output === null) return null
    if (input + output <= 0n) continue
    total += amount
    found = true
  }
  return found ? total : null
}

/**
 * A reader over `lookup`. With range reads (`seqBounds` and `spendRowsInRange`), every wait shares one poll of the feed
 * (`sharedSpendReader`); otherwise each wait polls its own request.
 */
export function createRequestSpendReader(
  lookup: SpendLookup,
  defaultTimeoutMs = DEFAULT_SPEND_WAIT_TIMEOUT_MS,
  sleepFn: (delayMs: number) => Promise<void> = sleep,
): RequestSpendReader {
  // The default wait ends as soon as the caller's signal fires: a reader given up on returns at once.
  const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> => (sleepFn === sleep ? waitUnlessStopped(ms, signal) : sleepFn(ms))
  if (lookup.seqBounds && lookup.spendRowsInRange) {
    return sharedSpendReader({ ...lookup, seqBounds: lookup.seqBounds, spendRowsInRange: lookup.spendRowsInRange }, defaultTimeoutMs, pause)
  }
  return {
    async waitForSpend(input) {
      const timeoutMs = input.timeoutMs ?? defaultTimeoutMs
      const deadline = Date.now() + timeoutMs
      const lower = input.sellerPeerId.toLowerCase()
      // The first round always reads, so a timeout of 0 still reads once; every query after it needs time left.
      let first = true
      const mayQuery = (): boolean => !input.signal?.aborted && (first || deadline - Date.now() > 0)
      for (;;) {
        if (!mayQuery()) return null
        let rows: SpendRow[] | null = null
        try {
          rows = lookup.spendRows(input.requestId, lower)
          if (rows.length === 0 && input.sellerPeerId !== lower) {
            if (!mayQuery()) return null
            rows = lookup.spendRows(input.requestId, input.sellerPeerId)
          }
        } catch (error) {
          // A feed the buyer is writing is busy for a moment: read again within the time. Any other failure is no spend.
          if (!isBusyError(error)) return null
          rows = null
        }
        first = false
        const spend = rows === null ? null : inferenceSpendOf(rows)
        if (spend !== null) return spend
        const remaining = deadline - Date.now()
        if (remaining <= 0 || input.signal?.aborted) return null
        await pause(Math.min(SPEND_POLL_INTERVAL_MS, remaining), input.signal)
      }
    },
    close() {
      try {
        lookup.close?.()
      } catch {
        // Closing a reader never fails an audit.
      }
    },
  }
}

/** One wait of a shared reader: its request, the rows found for it by `seq`, and how it ends. */
interface SpendWaiter {
  requestId: string
  /** The seller's peer ID in lower case: rows match it in any case. */
  seller: string
  rows: Map<number, SpendRow>
  /** Whether the backward backlog read has reached the oldest row of the feed for this wait. */
  scanned: boolean
  /** The feed's highest `seq` when this wait's backlog began; forward reads must reach it before timeout 0 ends. */
  targetSeq: number | null
  /** Its time has run out: it ends once its first scan is done (or immediately if the feed is locked), so a timeout of 0 still reads an unlocked feed once. */
  expired: boolean
  finish: (spend: bigint | null) => void
}

/** A backward read of the feed shared by the waits that joined before it began: from `cursor` down to the first row. */
interface SpendBacklog {
  waiters: SpendWaiter[]
  /** The highest `seq` still to read. */
  cursor: number
}

/**
 * One poll of the feed for every wait of the reader. A wait that joins is read back from the newest row the poll has
 * seen to the oldest, together with every other wait that joined meanwhile, `SPEND_SCAN_ROW_BUDGET` `seq` IDs per read.
 * Every `SPEND_POLL_INTERVAL_MS` the poll asks the feed's highest `seq` (no scan) and reads only rows newer than the
 * last it read, in the same bounded ranges, for every wait at once. A turn of the event loop passes between reads, so
 * timers and request completions run while a populated feed is read.
 */
function sharedSpendReader(
  lookup: SpendLookup & Required<Pick<SpendLookup, 'seqBounds' | 'spendRowsInRange'>>,
  defaultTimeoutMs: number,
  pause: (ms: number, signal: AbortSignal | undefined) => Promise<void>,
): RequestSpendReader {
  const waiters = new Set<SpendWaiter>()
  /** Waits that joined since the last backlog began. */
  let joined: SpendWaiter[] = []
  let backlog: SpendBacklog | null = null
  /** The highest `seq` read for every wait; null before the poll first looks at the feed. */
  let scannedSeq: number | null = null
  let running = false
  let closed = false
  /** Ends the poll's idle pause early: a wait joined, or the reader closed. */
  let wake = new AbortController()

  const settle = (waiter: SpendWaiter, spend: bigint | null): void => {
    if (!waiters.delete(waiter)) return
    waiter.finish(spend)
  }
  const failAll = (): void => {
    for (const waiter of [...waiters]) settle(waiter, null)
    joined = []
    backlog = null
  }
  /** Reads `(afterSeq, upToSeq]` for `readers` and hands each its own rows. */
  const read = (afterSeq: number, upToSeq: number, readers: readonly SpendWaiter[]): void => {
    if (readers.length === 0 || upToSeq <= afterSeq) return
    // Each row goes only to the waits for its request ID: several waits for one request each receive it.
    const byRequestId = new Map<string, SpendWaiter[]>()
    for (const waiter of readers) {
      const bucket = byRequestId.get(waiter.requestId)
      if (bucket) bucket.push(waiter)
      else byRequestId.set(waiter.requestId, [waiter])
    }
    for (const row of lookup.spendRowsInRange(afterSeq, upToSeq, [...byRequestId.keys()])) {
      const seller = typeof row.sellerPeerId === 'string' ? row.sellerPeerId.toLowerCase() : ''
      for (const waiter of byRequestId.get(row.requestId) ?? []) {
        if (waiter.seller === seller) {
          waiter.rows.set(row.seq, { amountUsdc: row.amountUsdc, inputTokens: row.inputTokens, outputTokens: row.outputTokens, purpose: row.purpose })
        }
      }
    }
  }
  /** Whether a wait's first full read (backlog to the oldest row, and forward up to its starting `maxSeq`) is done. */
  const isReady = (waiter: SpendWaiter): boolean => (
    waiter.scanned && waiter.targetSeq !== null && scannedSeq !== null && scannedSeq >= waiter.targetSeq
  )
  /** Ends every wait whose first scan is done and that has spend, or whose time ran out. */
  const resolveReady = (): void => {
    for (const waiter of [...waiters]) {
      if (!isReady(waiter)) continue
      const spend = inferenceSpendOf([...waiter.rows.values()])
      if (spend !== null || waiter.expired) settle(waiter, spend)
    }
  }
  /** One step of the poll: at most one bounded read of new rows and one of the backlog. True when it read anything. */
  const step = (): boolean => {
    const { minSeq, maxSeq } = lookup.seqBounds()
    if (scannedSeq === null) scannedSeq = maxSeq
    else if (maxSeq > 0 && maxSeq < scannedSeq) scannedSeq = maxSeq
    let worked = false
    if (maxSeq > scannedSeq) {
      // Skip pruned empty `seq` gaps so a freshly emptied feed never steps through deleted IDs.
      if (minSeq > scannedSeq + 1) scannedSeq = minSeq - 1
      const upTo = Math.min(maxSeq, scannedSeq + SPEND_SCAN_ROW_BUDGET)
      read(scannedSeq, upTo, [...waiters])
      scannedSeq = upTo
      worked = true
    }
    if (!backlog && joined.length > 0) {
      // Rows above `scannedSeq` reach these waits as new rows; rows a wait already holds are kept once, by `seq`.
      for (const waiter of joined) waiter.targetSeq = maxSeq
      backlog = { waiters: joined, cursor: scannedSeq }
      joined = []
    }
    if (backlog) {
      const readers = backlog.waiters.filter((waiter) => waiters.has(waiter))
      const after = Math.max(minSeq - 1, backlog.cursor - SPEND_SCAN_ROW_BUDGET, 0)
      if (readers.length > 0 && backlog.cursor > after) {
        read(after, backlog.cursor, readers)
        worked = true
      }
      backlog.cursor = after
      if (readers.length === 0 || after <= Math.max(minSeq - 1, 0)) {
        for (const waiter of readers) waiter.scanned = true
        backlog = null
        // The next waits to join start their own backlog at once.
        if (joined.length > 0) worked = true
      }
    }
    resolveReady()
    return worked
  }
  const poll = async (): Promise<void> => {
    running = true
    try {
      // Waits asked for together (one `Promise.all`) join before the first read, and share one backlog.
      await new Promise<void>((resolve) => setImmediate(resolve))
      while (!closed && waiters.size > 0) {
        let worked: boolean
        try {
          worked = step()
        } catch (error) {
          // A feed the buyer is writing is busy for a moment: read again after a pause, where the poll stood. Any
          // other failure is no spend for every wait it read for.
          if (!isBusyError(error)) {
            failAll()
            return
          }
          // A wait with no time left (such as timeout 0) has no budget to retry a locked feed.
          for (const waiter of [...waiters]) if (waiter.expired) settle(waiter, null)
          worked = false
        }
        if (closed || waiters.size === 0) return
        if (worked) {
          await new Promise<void>((resolve) => setImmediate(resolve))
        } else {
          wake = new AbortController()
          await pause(SPEND_POLL_INTERVAL_MS, wake.signal)
        }
      }
    } finally {
      running = false
    }
  }

  return {
    waitForSpend(input) {
      if (closed || input.signal?.aborted) return Promise.resolve(null)
      const timeoutMs = input.timeoutMs ?? defaultTimeoutMs
      return new Promise<bigint | null>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const onAbort = (): void => settle(waiter, null)
        const waiter: SpendWaiter = {
          requestId: input.requestId,
          seller: input.sellerPeerId.toLowerCase(),
          rows: new Map(),
          scanned: false,
          targetSeq: null,
          expired: timeoutMs <= 0,
          finish: (spend) => {
            if (timer) clearTimeout(timer)
            input.signal?.removeEventListener('abort', onAbort)
            resolve(spend)
          },
        }
        waiters.add(waiter)
        joined.push(waiter)
        input.signal?.addEventListener('abort', onAbort, { once: true })
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            waiter.expired = true
            settle(waiter, isReady(waiter) ? inferenceSpendOf([...waiter.rows.values()]) : null)
          }, timeoutMs)
        }
        wake.abort()
        if (!running) void poll()
      })
    },
    close() {
      closed = true
      failAll()
      wake.abort()
      try {
        lookup.close?.()
      } catch {
        // Closing a reader never fails an audit.
      }
    },
  }
}

/**
 * Query for the feed's lowest and highest `seq` primary keys: written as two single-aggregate subqueries so SQLite uses
 * two primary-key searches rather than scanning a covering index on every poll step.
 */
export const SPEND_SEQ_BOUNDS_SQL = 'SELECT COALESCE((SELECT MIN(seq) FROM spend_events), 0) AS minSeq, COALESCE((SELECT MAX(seq) FROM spend_events), 0) AS maxSeq'

/** Whether a SQLite error is a lock another connection holds: busy or locked, which passes once it lets go. */
function isBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'))) return true
  const message = error instanceof Error ? error.message : ''
  return message.includes('database is locked') || message.includes('database is busy')
}

function wholeBigInt(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^\d{1,40}$/.test(value)) return null
  return BigInt(value)
}
