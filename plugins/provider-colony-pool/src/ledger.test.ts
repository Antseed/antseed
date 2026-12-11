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
