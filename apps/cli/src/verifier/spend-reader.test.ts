import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { SPEND_ATTRIBUTION_DB_FILE, SpendAttributionFeed } from '../proxy/spend-attribution.js'
import {
  SPEND_SEQ_BOUNDS_SQL,
  createRequestSpendReader,
  inferenceSpendOf,
  openRequestSpendReader,
  verifierSpendTag,
  type SpendLookup,
  type SpendRangeRow,
} from './spend-reader.js'

const SELLER = 'ab'.repeat(20)
const OTHER_SELLER = 'cd'.repeat(20)
const TAG = verifierSpendTag('0123456789abcdef-run')

/** A buyer's spend feed in a fresh data dir, as the buyer proxy keeps it. */
function buyerFeed() {
  const dataDir = mkdtempSync(join(tmpdir(), 'spend-reader-'))
  const feed = new SpendAttributionFeed(undefined, { path: join(dataDir, SPEND_ATTRIBUTION_DB_FILE) })
  const spend = (requestId: string | null, amountUsdc: string, tokens: { input?: string; output?: string; seller?: string } = {}) => feed.record({
    requestId, sellerPeerId: tokens.seller ?? SELLER, amountUsdc,
    inputTokens: tokens.input ?? '0', cachedInputTokens: '0', outputTokens: tokens.output ?? '0', outputImages: '0',
  })
  return { dataDir, feed, spend, cleanup: () => { feed.close(); rmSync(dataDir, { recursive: true, force: true }) } }
}

test('reads the buyer-signed inference spend of a tagged audit request', async () => {
  const { dataDir, feed, spend, cleanup } = buyerFeed()
  try {
    feed.track('req-1', TAG)
    spend('req-1', '1234', { input: '8000', output: '20' })
    const reader = await openRequestSpendReader({ dataDir, timeoutMs: 0 })
    assert.ok(reader, 'the feed file opens read-only')
    assert.equal(await reader.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER }), 1234n)
    assert.equal(await reader.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER.toUpperCase() }), 1234n, 'the seller ID in any case')
    reader.close()
  } finally {
    cleanup()
  }
})

test('ignores headroom signatures without tokens, routing purchases, other sellers and other requests', async () => {
  const { dataDir, feed, spend, cleanup } = buyerFeed()
  try {
    feed.track('req-1', TAG)
    feed.track('req-routing', TAG, 'routing')
    feed.track('req-other', TAG)
    // A headroom or catch-up signature for the request carries no tokens: not the request's inference.
    spend('req-1', '900')
    spend('req-1', '1234', { input: '8000', output: '20' })
    spend('req-routing', '50', { input: '10', output: '1' })
    spend('req-other', '777', { input: '10', output: '1', seller: OTHER_SELLER })
    const reader = await openRequestSpendReader({ dataDir, timeoutMs: 0 })
    assert.ok(reader)
    assert.equal(await reader.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER }), 1234n)
    assert.equal(await reader.waitForSpend({ requestId: 'req-routing', sellerPeerId: SELLER }), null, 'routing spend is not inference')
    assert.equal(await reader.waitForSpend({ requestId: 'req-other', sellerPeerId: SELLER }), null, 'another seller\'s spend')
    assert.equal(await reader.waitForSpend({ requestId: 'req-unknown', sellerPeerId: SELLER }), null)
    reader.close()
  } finally {
    cleanup()
  }
})

test('sums every delivered-response signature of the request', async () => {
  const { dataDir, feed, spend, cleanup } = buyerFeed()
  try {
    feed.track('req-1', TAG)
    spend('req-1', '1000', { input: '8000', output: '0' })
    spend('req-1', '234', { input: '0', output: '20' })
    const reader = await openRequestSpendReader({ dataDir, timeoutMs: 0 })
    assert.equal(await reader!.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER }), 1234n)
    reader!.close()
  } finally {
    cleanup()
  }
})

test('waits for spend signed after the answer, and gives up at the timeout or the stop signal', async () => {
  // A feed of rows numbered from 1 in the order they were written, read in ranges as the buyer's feed is.
  const rows: SpendRangeRow[] = []
  const lookup: SpendLookup = {
    seqBounds: () => ({ minSeq: rows.length > 0 ? 1 : 0, maxSeq: rows.length }),
    spendRowsInRange: (afterSeq, upToSeq, requestIds) => rows.filter((row) => row.seq > afterSeq && row.seq <= upToSeq && requestIds.includes(row.requestId)),
  }
  let sleeps = 0
  const reader = createRequestSpendReader(lookup, 60_000, async () => {
    sleeps += 1
    if (sleeps === 2) rows.push({ seq: rows.length + 1, requestId: 'req-1', sellerPeerId: SELLER, amountUsdc: '42', inputTokens: '10', outputTokens: '1', purpose: null })
  })
  const timedOut = createRequestSpendReader(lookup, 0)
  const failing = createRequestSpendReader({
    seqBounds: () => { throw new Error('database is locked') },
    spendRowsInRange: () => [],
  }, 0)
  try {
    assert.equal(await reader.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER }), 42n)
    assert.equal(sleeps, 2)
    const stop = new AbortController()
    stop.abort()
    assert.equal(await reader.waitForSpend({ requestId: 'req-2', sellerPeerId: SELLER, signal: stop.signal }), null)
    const started = Date.now()
    assert.equal(await timedOut.waitForSpend({ requestId: 'req-2', sellerPeerId: SELLER }), null)
    assert.ok(Date.now() - started < 1_000)
    assert.equal(await failing.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER }), null, 'an unreadable feed is no spend')
  } finally {
    reader.close()
    timedOut.close()
    failing.close()
  }
})

/**
 * A buyer's feed whose file another writer locks after the reader opened it. The feed runs in rollback-journal mode here:
 * in WAL mode readers never wait on a writer, but an exclusive writer on a rollback-journal file makes every reader's
 * query wait for SQLite's busy timeout.
 */
async function lockedFeedAfterReaderOpens() {
  const { dataDir, feed, cleanup } = buyerFeed()
  const path = join(dataDir, SPEND_ATTRIBUTION_DB_FILE)
  feed.track('req-1', TAG)
  feed.close()
  const setup = new Database(path)
  setup.pragma('journal_mode = DELETE')
  setup.close()
  const reader = await openRequestSpendReader({ dataDir, timeoutMs: 10_000 })
  assert.ok(reader, 'the feed file opens read-only')
  const writer = new Database(path)
  writer.pragma('locking_mode = EXCLUSIVE')
  writer.exec('BEGIN EXCLUSIVE')
  // The spend row the buyer signs while the file is locked; readers see it once the writer commits.
  writer.prepare(`
    INSERT INTO spend_events (tag, request_id, buyer_identity, seller_peer_id, amount_usdc, input_tokens, cached_input_tokens, output_tokens, output_images, at, purpose)
    VALUES (?, 'req-1', 'buyer', ?, '1234', '8000', '0', '20', '0', ?, NULL)
  `).run(TAG, SELLER, Date.now())
  const release = () => {
    if (!writer.open || !writer.inTransaction) return
    writer.exec('COMMIT')
    writer.pragma('locking_mode = NORMAL')
    // The exclusive lock is dropped at the next read in normal mode.
    writer.prepare('SELECT count(*) FROM spend_events').get()
  }
  return {
    reader,
    release,
    close: () => {
      try {
        release()
      } finally {
        if (writer.open) writer.close()
        reader.close()
        cleanup()
      }
    },
  }
}

test('a feed locked after the reader opened never blocks the event loop past the caller\'s stop signal', async () => {
  const locked = await lockedFeedAfterReaderOpens()
  try {
    let ticked = false
    const tick = setTimeout(() => { ticked = true }, 20)
    const signal = AbortSignal.timeout(150)
    const started = Date.now()
    const spends = await Promise.all(Array.from({ length: 4 }, () => locked.reader.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER, timeoutMs: 10_000, signal })))
    const elapsed = Date.now() - started
    clearTimeout(tick)
    assert.deepEqual(spends, [null, null, null, null], 'no spend is readable before the stop signal')
    assert.ok(elapsed < 700, `the reads end at the stop signal, well before one SQLite busy wait (took ${elapsed} ms)`)
    assert.equal(ticked, true, 'a timer fires while the reads wait for the lock')
  } finally {
    locked.close()
  }
})

test('a read that finds the feed locked tries again until the lock is released', async () => {
  const locked = await lockedFeedAfterReaderOpens()
  try {
    const releaseTimer = setTimeout(locked.release, 80)
    try {
      assert.equal(await locked.reader.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER, timeoutMs: 1_500 }), 1234n)
    } finally {
      clearTimeout(releaseTimer)
    }
  } finally {
    locked.close()
  }
})

test('a wait on a locked feed ends at its timeout without a stop signal, including timeout 0', async () => {
  const locked = await lockedFeedAfterReaderOpens()
  try {
    const zeroStart = Date.now()
    assert.equal(await locked.reader.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER, timeoutMs: 0 }), null)
    assert.ok(Date.now() - zeroStart < 500, 'timeout 0 returns promptly when the feed is locked')
    const boundedStart = Date.now()
    assert.equal(await locked.reader.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER, timeoutMs: 120 }), null)
    assert.ok(Date.now() - boundedStart < 700, 'a bounded timeout ends promptly when the feed stays locked')
  } finally {
    locked.close()
  }
})

test('concurrent spend polling on a populated feed stays bounded and does not starve event-loop timers', async () => {
  const { dataDir, cleanup } = buyerFeed()
  const writer = new Database(join(dataDir, SPEND_ATTRIBUTION_DB_FILE))
  let timer: ReturnType<typeof setInterval> | undefined
  let late: ReturnType<typeof setTimeout> | undefined
  try {
    const insert = writer.prepare(`
      INSERT INTO spend_events (tag, request_id, buyer_identity, seller_peer_id, amount_usdc, input_tokens, cached_input_tokens, output_tokens, output_images, at, purpose)
      VALUES (?, ?, 'buyer', ?, ?, '8000', '0', '20', '0', ?, NULL)
    `)
    const indexes = (): string[] => (writer.prepare("SELECT name FROM pragma_index_list('spend_events')").all() as Array<{ name: string }>).map((row) => row.name).sort()
    // A buyer that has been running a while: tens of thousands of spend events, one already present near the end.
    const at = Date.now()
    writer.transaction(() => {
      for (let row = 0; row < 80_000; row += 1) insert.run(TAG, `req-old-${row}`, row % 2 === 0 ? SELLER : OTHER_SELLER, '100', at)
      insert.run(TAG, 'req-present', SELLER, '321', at)
    })()
    const before = indexes()
    // The poll's seq-bounds query uses two primary-key lookups rather than scanning spend_events or any covering index.
    const plan = (writer.prepare(`EXPLAIN QUERY PLAN ${SPEND_SEQ_BOUNDS_SQL}`).all() as Array<{ detail: string }>).map((row) => row.detail)
    assert.ok(plan.every((detail) => !/\bSCAN\s+spend_events\b/i.test(detail)), `seqBounds scanned spend_events: ${plan.join(' | ')}`)
    assert.equal(plan.filter((detail) => /\bSEARCH\s+spend_events\b/i.test(detail)).length, 2, `expected two primary-key searches: ${plan.join(' | ')}`)
    const reader = await openRequestSpendReader({ dataDir, timeoutMs: 700 })
    assert.ok(reader, 'the feed file opens read-only')
    const ticks: number[] = []
    const started = Date.now()
    timer = setInterval(() => ticks.push(Date.now()), 15)
    // The buyer signs one request's spend while every read is polling.
    late = setTimeout(() => insert.run(TAG, 'req-late', SELLER, '4321', Date.now()), 80)
    const [unknown, signed] = await Promise.all([
      Promise.all(Array.from({ length: 22 }, (_, index) => reader.waitForSpend({ requestId: `req-unknown-${index}`, sellerPeerId: SELLER }))),
      reader.waitForSpend({ requestId: 'req-late', sellerPeerId: SELLER }),
    ])
    const ended = Date.now()
    clearInterval(timer)
    const elapsed = ended - started
    const times = [started, ...ticks, ended]
    const maxGapMs = Math.max(...times.slice(1).map((time, index) => time - times[index]!))
    assert.deepEqual(unknown, Array.from({ length: 22 }, () => null))
    assert.equal(signed, 4321n)
    assert.ok(maxGapMs < 120, `a timer waited ${maxGapMs} ms while 23 reads polled the feed (${ticks.length} ticks in ${elapsed} ms)`)
    assert.ok(elapsed < 2_000, `23 reads with a 700 ms wait took ${elapsed} ms`)
    assert.equal(await reader.waitForSpend({ requestId: 'req-present', sellerPeerId: SELLER }), 321n)
    reader.close()
    // Read-only: opening and polling the reader added no index to the buyer's feed.
    assert.deepEqual(indexes(), before)
  } finally {
    if (timer) clearInterval(timer)
    if (late) clearTimeout(late)
    writer.close()
    cleanup()
  }
})

test('one shared poll reads a populated feed back to its first row, for more waits than one query names, even with no time to wait', async () => {
  const { dataDir, cleanup } = buyerFeed()
  const writer = new Database(join(dataDir, SPEND_ATTRIBUTION_DB_FILE))
  try {
    const insert = writer.prepare(`
      INSERT INTO spend_events (tag, request_id, buyer_identity, seller_peer_id, amount_usdc, input_tokens, cached_input_tokens, output_tokens, output_images, at, purpose)
      VALUES (?, ?, 'buyer', ?, ?, '8000', '0', '20', '0', ?, NULL)
    `)
    const at = Date.now()
    writer.transaction(() => {
      // The oldest row is the one asked for: it is found only by a scan that reaches the first row.
      insert.run(TAG, 'req-first', SELLER.toUpperCase(), '77', at)
      for (let row = 0; row < 9_000; row += 1) insert.run(TAG, `req-${row}`, row % 3 === 0 ? OTHER_SELLER : SELLER, String(row + 1), at)
    })()
    const reader = await openRequestSpendReader({ dataDir, timeoutMs: 0 })
    assert.ok(reader)
    assert.equal(await reader.waitForSpend({ requestId: 'req-first', sellerPeerId: SELLER }), 77n, 'a timeout of 0 still reads the whole feed once')
    // 450 waits at once: their request IDs span three queries of a range, and their rows three ranges of the feed.
    const asked = Array.from({ length: 450 }, (_, index) => index * 20)
    const spends = await Promise.all(asked.map((row) => reader.waitForSpend({ requestId: `req-${row}`, sellerPeerId: SELLER })))
    assert.deepEqual(spends, asked.map((row) => (row % 3 === 0 ? null : BigInt(row + 1))))
    reader.close()
  } finally {
    writer.close()
    cleanup()
  }
})

test('a feed that was recreated is read from its start again, for a wait already reading too', async () => {
  let rows: SpendRangeRow[] = [{ seq: 5_000, requestId: 'req-old', sellerPeerId: SELLER, amountUsdc: '1', inputTokens: '1', outputTokens: '1', purpose: null }]
  const reads: Array<[number, number]> = []
  const lookup: SpendLookup = {
    seqBounds: () => (rows.length === 0 ? { minSeq: 0, maxSeq: 0 } : { minSeq: rows[0]!.seq, maxSeq: rows.at(-1)!.seq }),
    spendRowsInRange: (after, upTo, ids) => {
      reads.push([after, upTo])
      return rows.filter((row) => row.seq > after && row.seq <= upTo && ids.includes(row.requestId))
    },
  }
  let pauses = 0
  const reader = createRequestSpendReader(lookup, 2_000, async () => {
    pauses += 1
    // The wait has read the old feed to its end; now the buyer starts a new one, counting from 1.
    if (pauses === 1) rows = [1, 2, 3].map((seq) => ({ seq, requestId: seq === 1 ? 'req-new' : `req-${seq}`, sellerPeerId: SELLER, amountUsdc: '77', inputTokens: '9', outputTokens: '1', purpose: null }))
    await new Promise((resolve) => setTimeout(resolve, 5))
  })
  try {
    assert.equal(await reader.waitForSpend({ requestId: 'req-new', sellerPeerId: SELLER }), 77n)
    assert.deepEqual(reads.at(-1), [0, 3], 'every row of the new feed')
  } finally {
    reader.close()
  }
})

test('a wait that times out before its first full backlog scan finishes returns null, never a partial sum', async () => {
  // Two rows for the same request sit in separate backlog ranges; the newer range returns 100n, then SQLITE_BUSY stalls
  // the older range until the 40 ms timeout expires mid-scan: the reader must return null, never a partial 100n sum.
  let firstDone = false
  const reader = createRequestSpendReader({
    seqBounds: () => ({ minSeq: 1, maxSeq: 8_000 }),
    spendRowsInRange(_afterSeq, throughSeq) {
      if (throughSeq === 8_000 && !firstDone) {
        firstDone = true
        return [{ seq: 7_500, requestId: 'req-split', sellerPeerId: SELLER, amountUsdc: '100', inputTokens: '8000', outputTokens: '20', purpose: null }]
      }
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
    },
  }, 40, async (ms) => new Promise<void>((resolve) => { setTimeout(resolve, Math.max(ms, 80)) }))
  try {
    assert.equal(await reader.waitForSpend({ requestId: 'req-split', sellerPeerId: SELLER }), null)
    assert.equal(firstDone, true, 'the first backlog chunk was read before the timeout fired')
  } finally {
    reader.close()
  }
})

test('closing a reader ends its pending waits with no spend at once', async () => {
  const { dataDir, cleanup } = buyerFeed()
  try {
    const reader = await openRequestSpendReader({ dataDir, timeoutMs: 60_000 })
    assert.ok(reader)
    const started = Date.now()
    const pending = Promise.all([reader.waitForSpend({ requestId: 'req-a', sellerPeerId: SELLER }), reader.waitForSpend({ requestId: 'req-b', sellerPeerId: SELLER })])
    setTimeout(() => reader.close(), 30)
    assert.deepEqual(await pending, [null, null])
    assert.ok(Date.now() - started < 1_000)
    assert.equal(await reader.waitForSpend({ requestId: 'req-a', sellerPeerId: SELLER }), null, 'a closed reader reads nothing')
  } finally {
    cleanup()
  }
})

test('without the feed, or with a file that is no feed, there is no reader and no failure', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'spend-reader-'))
  try {
    assert.equal(await openRequestSpendReader({ dataDir }), null, 'no feed file')
    writeFileSync(join(dataDir, SPEND_ATTRIBUTION_DB_FILE), 'not a database')
    assert.equal(await openRequestSpendReader({ dataDir }), null, 'a file that is no database')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the inference spend of rows is never guessed', () => {
  assert.equal(inferenceSpendOf([]), null)
  assert.equal(inferenceSpendOf([{ amountUsdc: '5', inputTokens: '0', outputTokens: '0', purpose: null }]), null)
  assert.equal(inferenceSpendOf([{ amountUsdc: '5', inputTokens: '1', outputTokens: '0', purpose: 'routing' }]), null)
  assert.equal(inferenceSpendOf([{ amountUsdc: '5', inputTokens: '1', outputTokens: '0', purpose: null }]), 5n)
  assert.equal(inferenceSpendOf([{ amountUsdc: '-5', inputTokens: '1', outputTokens: '0', purpose: null }]), null)
  assert.equal(inferenceSpendOf([{ amountUsdc: '5.5', inputTokens: '1', outputTokens: '0', purpose: null }]), null)
})

test('the verifier\'s spend tag is a tag the buyer accepts', () => {
  assert.equal(verifierSpendTag('0123456789abcdef-more'), 'verifier-billing-0123456789abcdef')
  assert.match(verifierSpendTag('run/with spaces!'), /^[A-Za-z0-9:_-]{1,128}$/)
  assert.equal(verifierSpendTag('!!!'), 'verifier-billing-run')
})
