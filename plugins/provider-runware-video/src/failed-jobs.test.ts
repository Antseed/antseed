import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_DEADLINE_MS } from './api.js';
import { FAILED_JOB_RETENTION_MS, FAILED_JOBS_DIR, failedJobStore } from './failed-jobs.js';

const A = '0b8f9c3e-6a52-4c1f-9d55-2f0f6c1b7a10';
const B = '1c9e0d4f-7b63-4d2a-8e66-3a1d7c2b8b21';
let dataDir: string;
const folder = () => join(dataDir, FAILED_JOBS_DIR);
const saved = () => readdirSync(folder()).filter((name) => name.endsWith('.json')).sort();
const write = (taskUUID: string, contents: string) => {
  mkdirSync(folder(), { recursive: true });
  writeFileSync(join(folder(), `${taskUUID}.json`), contents);
};

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'runware-failed-jobs-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('failedJobStore', () => {
  it('keeps each failure in its own file, across a restart, and beside those another provider saved', () => {
    const one = failedJobStore(dataDir);
    const other = failedJobStore(dataDir);
    expect(one.record(A, { acceptedAt: Date.now(), reason: 'refused' })).toBe(true);
    expect(other.record(B, { acceptedAt: Date.now(), reason: 'timed out' })).toBe(true);
    expect(saved()).toEqual([`${A}.json`, `${B}.json`].sort());
    // Already-open stores see each other's failures at once: nothing is cached.
    expect(other.lookup(A)).toMatchObject({ reason: 'refused' });
    expect(failedJobStore(dataDir).lookup(B)).toMatchObject({ reason: 'timed out' });
    expect(failedJobStore(dataDir).lookup('unknown')).toBeUndefined();
  });

  it('never loses a failure two writers save from the same moment', () => {
    // Each record is its own file: no writer reads, merges and replaces another's.
    const writers = [failedJobStore(dataDir), failedJobStore(dataDir)];
    writers[0]!.record(A, { acceptedAt: Date.now(), reason: 'first' });
    writers[1]!.record(B, { acceptedAt: Date.now(), reason: 'second' });
    const fresh = failedJobStore(dataDir);
    expect(fresh.lookup(A)).toMatchObject({ reason: 'first' });
    expect(fresh.lookup(B)).toMatchObject({ reason: 'second' });
  });

  it('keeps a failure a day past its deadline, then removes it', () => {
    write(A, JSON.stringify({ acceptedAt: Date.now() - JOB_DEADLINE_MS - 1, reason: 'past its deadline' }));
    write(B, JSON.stringify({ acceptedAt: Date.now() - FAILED_JOB_RETENTION_MS - 1, reason: 'expired' }));
    // A seller clock set back after the deadline must still find the first.
    expect(failedJobStore(dataDir).lookup(A)).toMatchObject({ reason: 'past its deadline' });
    expect(saved()).toEqual([`${A}.json`]);
  });

  it('removes old records when a failure is saved at most once an hour, not on every save', () => {
    const store = failedJobStore(dataDir);
    write(B, JSON.stringify({ acceptedAt: Date.now() - FAILED_JOB_RETENTION_MS - 1, reason: 'expired' }));
    expect(store.record(A, { acceptedAt: Date.now(), reason: 'refused' })).toBe(true);
    expect(saved()).toEqual([`${A}.json`, `${B}.json`].sort());
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61 * 60_000);
    const C = '2d0f1e5a-8c74-4e3b-9f77-4b2e8d3c9c32';
    expect(store.record(C, { acceptedAt: Date.now(), reason: 'refused' })).toBe(true);
    expect(saved()).toEqual([`${A}.json`, `${C}.json`].sort());
    vi.useRealTimers();
  });

  it('saves no failure already past retention, which its deadline ends anyway', () => {
    const store = failedJobStore(dataDir);
    expect(store.record(A, { acceptedAt: Date.now() - FAILED_JOB_RETENTION_MS - 1, reason: 'deadline' }, { keepUnsaved: true })).toBe(true);
    expect(store.lookup(A)).toBeUndefined();
    expect(() => saved()).toThrow();
  });

  it('answers unreadable for a job whose record can\'t be read, and only for it', () => {
    write(A, '{not json');
    const store = failedJobStore(dataDir);
    expect(store.lookup(A)).toBe('unreadable');
    expect(store.lookup(B)).toBeUndefined();
    write(A, JSON.stringify({ unexpected: true }));
    expect(store.lookup(A)).toBe('unreadable');
    write(A, JSON.stringify({ acceptedAt: Date.now(), reason: 'refused' }));
    expect(store.lookup(A)).toMatchObject({ reason: 'refused' });
  });

  it('remembers a failure it must report though it can\'t save it, and saves it with the next one it can', () => {
    // A file where the folder belongs: nothing can be saved.
    writeFileSync(folder(), '');
    const store = failedJobStore(dataDir);
    expect(store.record(A, { acceptedAt: Date.now(), reason: 'deadline' }, { keepUnsaved: true })).toBe(false);
    expect(store.lookup(A)).toMatchObject({ reason: 'deadline' });
    // Without keepUnsaved, nothing is kept.
    expect(store.record(B, { acceptedAt: Date.now(), reason: 'refused' })).toBe(false);
    rmSync(folder());
    expect(store.lookup(B)).toBeUndefined();
    expect(store.record(B, { acceptedAt: Date.now(), reason: 'refused' })).toBe(true);
    expect(saved()).toEqual([`${A}.json`, `${B}.json`].sort());
    expect(JSON.parse(readFileSync(join(folder(), `${A}.json`), 'utf8'))).toMatchObject({ reason: 'deadline' });
  });

  it('keeps failures in memory without a data directory', () => {
    const store = failedJobStore(undefined);
    expect(store.record(A, { acceptedAt: Date.now(), reason: 'refused' })).toBe(true);
    expect(store.lookup(A)).toMatchObject({ reason: 'refused' });
  });
});
