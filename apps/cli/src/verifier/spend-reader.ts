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

/** Where the reader looks a request's spend events up: by request ID and seller. */
export interface SpendLookup {
  spendRows(requestId: string, sellerPeerId: string): SpendRow[]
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
    const needed = ['request_id', 'seller_peer_id', 'amount_usdc', 'input_tokens', 'output_tokens']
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
    return {
      spendRows(requestId, sellerPeerId) {
        if (!db.open) return []
        return select.all(requestId, sellerPeerId) as SpendRow[]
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

export function createRequestSpendReader(
  lookup: SpendLookup,
  defaultTimeoutMs = DEFAULT_SPEND_WAIT_TIMEOUT_MS,
  sleepFn: (delayMs: number) => Promise<void> = sleep,
): RequestSpendReader {
  // The default wait ends as soon as the caller's signal fires: a reader given up on returns at once.
  const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> => (sleepFn === sleep ? waitUnlessStopped(ms, signal) : sleepFn(ms))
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
