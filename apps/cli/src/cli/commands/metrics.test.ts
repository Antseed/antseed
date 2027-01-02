import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MeteringStorage } from '@antseed/node/metering';
import { advanceMeteringTotals, collectMetrics } from './metrics.js';

function insertEvent(storage: MeteringStorage, id: string, timestamp: number, totalTokens: number): void {
  storage.insertEvent({
    eventId: id,
    sessionId: 's',
    timestamp,
    provider: 'openai',
    sellerPeerId: 'seller',
    buyerPeerId: 'buyer',
    tokens: { inputTokens: totalTokens, outputTokens: 0, totalTokens, method: 'content-length', confidence: 'high' },
    latencyMs: 1,
    statusCode: 200,
    wasStreaming: false,
  });
}

test('advanceMeteringTotals reads the ledger a chunk at a time and reports when caught up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-metrics-'));
  const path = join(dir, 'metering.db');
  const writer = new MeteringStorage(path);
  try {
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) insertEvent(writer, `e${i}`, now, 10);

    const reader = new MeteringStorage(path, { readonly: true });
    try {
      let totals = advanceMeteringTotals(path, reader, 2);
      assert.equal(totals.caughtUp, false);
      assert.equal(totals.events.requests, 2);
      totals = advanceMeteringTotals(path, reader, 2);
      totals = advanceMeteringTotals(path, reader, 2);
      assert.equal(totals.caughtUp, true);
      assert.equal(totals.events.requests, 5);
      assert.equal(totals.events.totalTokens, 50);
      assert.equal(totals.eventDays.get(Math.floor(now / 86_400_000))?.requests, 5);

      insertEvent(writer, 'e5', now, 10);
      totals = advanceMeteringTotals(path, reader, 2);
      assert.equal(totals.caughtUp, true);
      assert.equal(totals.events.requests, 6);
    } finally {
      reader.close();
    }
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function caughtUpTotals(path: string) {
  const reader = new MeteringStorage(path, { readonly: true });
  try {
    let totals = advanceMeteringTotals(path, reader, 1_000);
    while (!totals.caughtUp) totals = advanceMeteringTotals(path, reader, 1_000);
    return totals;
  } finally {
    reader.close();
  }
}

test('advanceMeteringTotals starts over when the ledger file is replaced with one of equal or larger size', () => {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-metrics-'));
  const path = join(dir, 'metering.db');
  try {
    const now = Date.now();
    const first = new MeteringStorage(path);
    for (let i = 0; i < 3; i += 1) insertEvent(first, `a${i}`, now, 10);
    first.close();
    assert.equal(caughtUpTotals(path).events.totalTokens, 30);

    for (const [count, tokens] of [[3, 7], [5, 1]] as const) {
      const next = join(dir, `next-${count}.db`);
      const replacement = new MeteringStorage(next);
      for (let i = 0; i < count; i += 1) insertEvent(replacement, `b${count}-${i}`, now, tokens);
      replacement.close();
      rmSync(path, { force: true });
      rmSync(`${path}-wal`, { force: true });
      rmSync(`${path}-shm`, { force: true });
      renameSync(next, path);
      const totals = caughtUpTotals(path);
      assert.equal(totals.events.requests, count);
      assert.equal(totals.events.totalTokens, count * tokens);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('advanceMeteringTotals starts over when the ledger is rebuilt in place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-metrics-'));
  const path = join(dir, 'metering.db');
  const writer = new MeteringStorage(path);
  try {
    const now = Date.now();
    for (let i = 0; i < 3; i += 1) insertEvent(writer, `a${i}`, now, 10);
    assert.equal(caughtUpTotals(path).events.totalTokens, 30);

    // Same file, same rowids, different rows.
    writer.pruneOlderThan(now + 1);
    for (let i = 0; i < 3; i += 1) insertEvent(writer, `b${i}`, now, 2);
    const totals = caughtUpTotals(path);
    assert.equal(totals.events.requests, 3);
    assert.equal(totals.events.totalTokens, 6);
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const DAY = 86_400_000;

/** One request in its own ended session, with its receipt. */
function insertRequest(storage: MeteringStorage, id: string, timestamp: number): void {
  const tokens = { inputTokens: 60, outputTokens: 40, totalTokens: 100, method: 'content-length', confidence: 'high' } as const;
  const common = { sessionId: `${id}-session`, provider: 'openai', sellerPeerId: 'seller', buyerPeerId: 'buyer' };
  storage.upsertSession({
    ...common, startedAt: timestamp, endedAt: timestamp + 1, totalRequests: 1, totalTokens: 100, totalCostCents: 1,
    avgLatencyMs: 1, peerSwitches: 0, disputedReceipts: 0,
  });
  storage.insertEvent({ ...common, eventId: id, timestamp, tokens, latencyMs: 1, statusCode: 200, wasStreaming: false });
  storage.insertReceipt({
    ...common, receiptId: `${id}-receipt`, eventId: id, timestamp, tokens,
    unitPriceCentsPerThousandTokens: 100, costCents: 10, signature: 'a'.repeat(128),
  });
}

function pruneOlderThan(storage: MeteringStorage, olderThanMs: number) {
  return storage.pruneFinishedSessions({ olderThanMs, keepBuyerPeerIds: () => [], liveSessionIds: () => [], channelHistoryStartMs: 0 });
}

/** The seller's cumulative metering metrics, scraped as Prometheus would. */
async function scrapeTotals(dataDir: string): Promise<Record<string, number>> {
  const body = await collectMetrics({ role: 'seller' }, dataDir, join(dataDir, 'config.json'));
  const value = (name: string) => Number(body.split('\n').find((line) => line.startsWith(`${name}{`))?.split(' ').at(-1));
  return {
    sessions: value('antseed_seller_sessions_total'),
    requests: value('antseed_seller_metering_requests_total'),
    tokens: value('antseed_seller_metering_tokens_total'),
    inputTokens: value('antseed_seller_metering_input_tokens_total'),
    outputTokens: value('antseed_seller_metering_output_tokens_total'),
    revenueUsd: Math.round(value('antseed_seller_receipt_revenue_usd_total') * 1e6) / 1e6,
  };
}

function totalsOf(requests: number): Record<string, number> {
  return {
    sessions: requests, requests, tokens: requests * 100, inputTokens: requests * 60, outputTokens: requests * 40,
    revenueUsd: Math.round(requests * 1e5) / 1e6,
  };
}

test('seller totals do not change when retention prunes the ledger, for a running or a restarted exporter', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-metrics-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir);
  const now = Date.now();
  let writer = new MeteringStorage(join(dataDir, 'metering.db'));
  try {
    for (let i = 0; i < 3; i += 1) insertRequest(writer, `old${i}`, now - 40 * DAY);
    insertRequest(writer, 'recent', now - 2 * DAY);
    assert.deepEqual(await scrapeTotals(dataDir), totalsOf(4));

    // No new request between the scrapes, only pruning.
    assert.equal((await pruneOlderThan(writer, now - 30 * DAY)).sessionsDeleted, 3);
    assert.deepEqual(await scrapeTotals(dataDir), totalsOf(4));

    // The newest record goes too, below the exporter's cursor.
    await pruneOlderThan(writer, now - DAY);
    assert.deepEqual(await scrapeTotals(dataDir), totalsOf(4));

    // New rows reuse the rowids of the pruned ones.
    for (let i = 0; i < 6; i += 1) insertRequest(writer, `new${i}`, now - 2 * DAY);
    assert.deepEqual(await scrapeTotals(dataDir), totalsOf(10));

    // Records inserted and pruned between two scrapes still count.
    insertRequest(writer, 'unseen', now - 40 * DAY);
    await pruneOlderThan(writer, now - 30 * DAY);
    assert.deepEqual(await scrapeTotals(dataDir), totalsOf(11));

    // The row at the exporter's cursor goes, its rowid is given out again and pruned again, and a higher one stays.
    insertRequest(writer, 'cursor', now - 40 * DAY);
    assert.deepEqual(await scrapeTotals(dataDir), totalsOf(12));
    await pruneOlderThan(writer, now - 30 * DAY);
    insertRequest(writer, 'reused', now - 40 * DAY);
    insertRequest(writer, 'higher', now - 2 * DAY);
    await pruneOlderThan(writer, now - 30 * DAY);
    assert.deepEqual(await scrapeTotals(dataDir), totalsOf(14));

    // An exporter that starts now has seen none of the pruned records (the path is what it remembers).
    writer.close();
    const moved = join(dir, 'moved');
    renameSync(dataDir, moved);
    writer = new MeteringStorage(join(moved, 'metering.db'));
    assert.deepEqual(await scrapeTotals(moved), totalsOf(14));
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('advanceMeteringTotals counts records pruned while it is still reading the ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-metrics-'));
  const path = join(dir, 'metering.db');
  const writer = new MeteringStorage(path);
  try {
    const now = Date.now();
    for (let i = 0; i < 4; i += 1) insertRequest(writer, `old${i}`, now - 40 * DAY);
    for (let i = 0; i < 2; i += 1) insertRequest(writer, `new${i}`, now);
    const reader = new MeteringStorage(path, { readonly: true });
    try {
      assert.equal(advanceMeteringTotals(path, reader, 2).caughtUp, false);
    } finally {
      reader.close();
    }
    // Two of the four were read, two were not.
    await pruneOlderThan(writer, now - 30 * DAY);
    const totals = caughtUpTotals(path);
    assert.equal(totals.events.requests, 6);
    assert.equal(totals.events.totalTokens, 600);
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
