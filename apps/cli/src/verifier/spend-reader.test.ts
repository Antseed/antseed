import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { SPEND_ATTRIBUTION_DB_FILE, SpendAttributionFeed } from '../proxy/spend-attribution.js'
import {
  createRequestSpendReader,
  inferenceSpendOf,
  openRequestSpendReader,
  verifierSpendTag,
  type SpendLookup,
  type SpendRow,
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
  const rows: SpendRow[] = []
  const lookup: SpendLookup = { spendRows: (requestId, seller) => (requestId === 'req-1' && seller === SELLER ? rows : []) }
  let sleeps = 0
  const reader = createRequestSpendReader(lookup, 60_000, async () => {
    sleeps += 1
    if (sleeps === 2) rows.push({ amountUsdc: '42', inputTokens: '10', outputTokens: '1', purpose: null })
  })
  assert.equal(await reader.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER }), 42n)
  assert.equal(sleeps, 2)
  const stop = new AbortController()
  stop.abort()
  assert.equal(await reader.waitForSpend({ requestId: 'req-2', sellerPeerId: SELLER, signal: stop.signal }), null)
  const started = Date.now()
  assert.equal(await createRequestSpendReader(lookup, 0).waitForSpend({ requestId: 'req-2', sellerPeerId: SELLER }), null)
  assert.ok(Date.now() - started < 1_000)
  const failing = createRequestSpendReader({ spendRows: () => { throw new Error('database is locked') } }, 0)
  assert.equal(await failing.waitForSpend({ requestId: 'req-1', sellerPeerId: SELLER }), null, 'an unreadable feed is no spend')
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
