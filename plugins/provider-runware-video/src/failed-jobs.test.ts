import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_DEADLINE_MS } from './api.js';
import { FAILED_JOB_RETENTION_MS, FAILED_JOBS_FILE, failedJobStore } from './failed-jobs.js';

const A = '0b8f9c3e-6a52-4c1f-9d55-2f0f6c1b7a10';
const B = '1c9e0d4f-7b63-4d2a-8e66-3a1d7c2b8b21';
let dir: string;
const saved = () => JSON.parse(readFileSync(join(dir, FAILED_JOBS_FILE), 'utf8')) as Record<string, unknown>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'runware-failed-jobs-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('failedJobStore', () => {
  it('keeps a failure across a restart, and merges with what another provider saved', () => {
    const one = failedJobStore(dir);
    const other = failedJobStore(dir);
    expect(one.record(A, { acceptedAt: Date.now(), reason: 'refused' })).toBe(true);
    expect(other.record(B, { acceptedAt: Date.now(), reason: 'timed out' })).toBe(true);
    expect(Object.keys(saved()).sort()).toEqual([A, B].sort());
    expect(failedJobStore(dir).lookup(A)).toMatchObject({ reason: 'refused' });
    expect(failedJobStore(dir).lookup('unknown')).toBeUndefined();
  });

  it('sees a failure another running provider saved after it read the file', () => {
    const one = failedJobStore(dir);
    const other = failedJobStore(dir);
    expect(other.lookup(A)).toBeUndefined();
    expect(one.record(A, { acceptedAt: Date.now(), reason: 'refused' })).toBe(true);
    expect(other.lookup(A)).toMatchObject({ reason: 'refused' });
    // A copy already read is kept while the file can't be read, but a job missing from it isn't taken as unfailed.
    writeFileSync(join(dir, FAILED_JOBS_FILE), '{not json');
    expect(other.lookup(A)).toMatchObject({ reason: 'refused' });
    expect(other.lookup(B)).toBe('unreadable');
  });

  it('keeps a failure a day past its deadline, then removes it when the file is read', () => {
    writeFileSync(join(dir, FAILED_JOBS_FILE), JSON.stringify({
      [A]: { acceptedAt: Date.now() - JOB_DEADLINE_MS - 1, reason: 'past its deadline' },
      [B]: { acceptedAt: Date.now() - FAILED_JOB_RETENTION_MS - 1, reason: 'expired' },
    }));
    // A seller clock set back after the deadline must still find the first.
    expect(failedJobStore(dir).lookup(A)).toMatchObject({ reason: 'past its deadline' });
    expect(failedJobStore(dir).lookup(B)).toBeUndefined();
    expect(Object.keys(saved())).toEqual([A]);
  });

  it('answers unreadable, records nothing and keeps the file while it cannot be read, then reads it again', () => {
    writeFileSync(join(dir, FAILED_JOBS_FILE), '{not json');
    const store = failedJobStore(dir);
    expect(store.lookup(A)).toBe('unreadable');
    expect(store.record(A, { acceptedAt: Date.now(), reason: 'refused' })).toBe(false);
    expect(readFileSync(join(dir, FAILED_JOBS_FILE), 'utf8')).toBe('{not json');
    writeFileSync(join(dir, FAILED_JOBS_FILE), JSON.stringify({ [A]: { acceptedAt: Date.now(), reason: 'refused' } }));
    expect(store.lookup(A)).toMatchObject({ reason: 'refused' });
  });

  it('remembers a failure it must report though it can\'t save it, and saves it with the next one it can', () => {
    writeFileSync(join(dir, FAILED_JOBS_FILE), '{not json');
    const store = failedJobStore(dir);
    expect(store.record(A, { acceptedAt: Date.now(), reason: 'deadline' }, { keepUnsaved: true })).toBe(false);
    expect(store.lookup(A)).toMatchObject({ reason: 'deadline' });
    // Without keepUnsaved, nothing is kept.
    expect(store.record(B, { acceptedAt: Date.now(), reason: 'refused' })).toBe(false);
    expect(store.lookup(B)).toBe('unreadable');
    writeFileSync(join(dir, FAILED_JOBS_FILE), '{}');
    expect(store.record(B, { acceptedAt: Date.now(), reason: 'refused' })).toBe(true);
    expect(Object.keys(saved()).sort()).toEqual([A, B].sort());
  });

  it('keeps failures in memory without a data directory', () => {
    const store = failedJobStore(undefined);
    expect(store.record(A, { acceptedAt: Date.now(), reason: 'refused' })).toBe(true);
    expect(store.lookup(A)).toMatchObject({ reason: 'refused' });
  });
});
