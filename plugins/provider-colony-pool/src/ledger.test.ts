import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkerLedger } from './ledger.js';

const worker = '0x1000000000000000000000000000000000000001';

describe('WorkerLedger schema', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'worker-ledger-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('creates its schema once, decode speed included, and applies nothing twice on reopening', () => {
    const path = join(dir, 'ledger.db');
    const ledger = new WorkerLedger(path);
    ledger.recordConnect(worker, 'mac');
    ledger.saveRank(worker, { reliability: 0.95, firstByteMs: 100, failures: 0, benchedUntil: 0, tokensPerSecond: 42 }, 1);
    ledger.close();

    const again = new WorkerLedger(path);
    expect(again.loadRank(worker)).toMatchObject({ reliability: 0.95, firstByteMs: 100, tokensPerSecond: 42 });
    again.close();
    const versions = new Database(path, { readonly: true }).prepare('SELECT version FROM schema_version ORDER BY version').all();
    expect(versions).toEqual([{ version: 1 }]);
  });

  it('ends the connections a crashed pool left open at its last heartbeat, not at the restart', () => {
    const path = join(dir, 'ledger.db');
    const now = Date.now();
    const hour = 3600_000;
    const ledger = new WorkerLedger(path);
    ledger.recordConnect(worker, 'mac', now - 5 * hour);
    ledger.heartbeat(now - 4 * hour);
    // Opened after the last heartbeat: it counts from its start, never before it.
    const late = '0x2000000000000000000000000000000000000002';
    ledger.recordConnect(late, 'mac', now - 3.5 * hour);
    // The seller dies here, without closing either connection, and restarts hours later.
    ledger.close();

    const restarted = new WorkerLedger(path);
    expect(restarted.stats(worker, now).connectedSecondsLast7Days).toBe(3600);
    expect(restarted.stats(late, now).connectedSecondsLast7Days).toBe(0);
    const rows = new Database(path, { readonly: true }).prepare('SELECT worker, disconnected_at FROM connections ORDER BY id').all();
    expect(rows).toEqual([
      { worker, disconnected_at: now - 4 * hour },
      { worker: late, disconnected_at: now - 3.5 * hour },
    ]);
    restarted.close();
  });
});

describe('WorkerLedger connection history', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'worker-ledger-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const count = (path: string, where = '1'): number =>
    (new Database(path, { readonly: true }).prepare(`SELECT COUNT(*) AS n FROM connections WHERE ${where}`).get() as { n: number }).n;

  it('keeps each worker\'s newest connections only, however often it reconnects', () => {
    const path = join(dir, 'ledger.db');
    const ledger = new WorkerLedger(path);
    const now = Date.now();
    for (let i = 0; i < 300; i++) ledger.recordDisconnect(ledger.recordConnect(worker, 'mac', now + i), now + i);
    const open = ledger.recordConnect(worker, 'mac', now + 300);
    expect(count(path)).toBe(256);
    // Its open connection is the newest, never trimmed.
    expect(count(path, `id = ${open} AND disconnected_at IS NULL`)).toBe(1);
    ledger.close();
  });

  it('expires ended connections past the retention, keeping each worker\'s last one for its last-seen time', () => {
    const path = join(dir, 'ledger.db');
    const ledger = new WorkerLedger(path);
    const day = 24 * 3600_000;
    const now = Date.now();
    const other = '0x2000000000000000000000000000000000000002';
    ledger.recordDisconnect(ledger.recordConnect(worker, 'mac', now - 20 * day), now - 20 * day + 1000);
    ledger.recordDisconnect(ledger.recordConnect(worker, 'mac', now - 10 * day), now - 10 * day + 1000);
    ledger.recordDisconnect(ledger.recordConnect(worker, 'mac', now - day), now - day + 1000);
    ledger.recordDisconnect(ledger.recordConnect(other, 'mac', now - 30 * day), now - 30 * day + 1000);
    ledger.close();

    new WorkerLedger(path).close();
    expect(count(path, `worker = '${worker}'`)).toBe(1);
    expect(count(path, `worker = '${other}'`)).toBe(1);
  });

  it('caps connection rows across all workers, dropping those of workers that never earned first', () => {
    const path = join(dir, 'ledger.db');
    const ledger = new WorkerLedger(path);
    const earner = '0x3000000000000000000000000000000000000003';
    const now = Date.now();
    ledger.recordDisconnect(ledger.recordConnect(earner, 'mac', now - 1000), now - 500);
    ledger.recordEarning({ requestId: 'r1', worker: earner, grossUsdc: 1000n, workerUsdc: 900n, inputTokens: 1, outputTokens: 1 });
    ledger.close();
    // As many one-off joins by fresh wallets as an attacker likes, written straight to the table.
    const db = new Database(path);
    const insert = db.prepare('INSERT INTO connections (worker, agent, connected_at, disconnected_at, seen_at) VALUES (?, ?, ?, ?, ?)');
    db.transaction(() => {
      for (let i = 0; i < 100_010; i++) insert.run(`0x${i.toString(16).padStart(40, '0')}`, 'x', now, now + 1, now);
    })();
    db.close();

    const fresh = '0x0000000000000000000000000000000000000001';
    const reopened = new WorkerLedger(path);
    reopened.saveRank(fresh, { reliability: 0, firstByteMs: null, failures: 1, benchedUntil: now + 1000, tokensPerSecond: 0 }, 1);
    reopened.close();

    new WorkerLedger(path).close();
    expect(count(path)).toBe(100_000);
    expect(count(path, `worker = '${earner}'`)).toBe(1);
    // A wallet whose connections all went takes its rank with it.
    expect(count(path, `worker = '${fresh}'`)).toBe(0);
    const ranks = new Database(path, { readonly: true }).prepare('SELECT worker FROM worker_rank').all();
    expect(ranks).toEqual([]);
  });
});
