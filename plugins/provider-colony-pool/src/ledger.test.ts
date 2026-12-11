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
});
