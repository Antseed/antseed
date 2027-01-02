import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const sync = vi.hoisted(() => ({ fail: false, failOnce: null as string | null, calls: 0, paths: new Map<number, string>(), synced: [] as string[] }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      sync.paths.set(fd, String(args[0]));
      return fd;
    },
    fsyncSync: (fd: number) => {
      sync.calls += 1;
      const path = sync.paths.get(fd) ?? '';
      sync.synced.push(path);
      if (sync.fail || sync.failOnce === path) {
        sync.failOnce = null;
        throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
      }
      fs.fsyncSync(fd);
    },
  };
});

const { readDurableJsonRecord, readJsonRecordStrict, writeJsonFileAtomic } = await import('./json-file.js');

let dir: string;
afterEach(() => {
  sync.fail = false;
  sync.failOnce = null;
  sync.calls = 0;
  sync.paths.clear();
  sync.synced = [];
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('writeJsonFileAtomic', () => {
  it('writes the file for its owner only and syncs it and its directory before returning', () => {
    dir = mkdtempSync(join(tmpdir(), 'json-file-'));
    writeJsonFileAtomic(dir, 'record.json', { a: 1 });
    expect(readJsonRecordStrict(dir, 'record.json')).toEqual({ a: 1 });
    if (process.platform !== 'win32') expect(statSync(join(dir, 'record.json')).mode & 0o777).toBe(0o600);
    expect(sync.calls).toBe(process.platform === 'win32' ? 1 : 2);
  });

  it('puts each directory it creates on disk in its parent, so a power loss can\'t take the new path with the record', () => {
    dir = mkdtempSync(join(tmpdir(), 'json-file-'));
    const nested = join(dir, 'a', 'b');
    writeJsonFileAtomic(nested, 'record.json', { a: 1 });
    expect(readJsonRecordStrict(nested, 'record.json')).toEqual({ a: 1 });
    if (process.platform === 'win32') return;
    const synced = sync.synced.filter((path) => !path.endsWith('.tmp'));
    // The parents of b and of a first, then b itself for the record's rename.
    expect(synced).toEqual([join(dir, 'a'), dir, nested]);
    // A directory that exists already needs only the rename synced.
    sync.synced = [];
    writeJsonFileAtomic(nested, 'record.json', { a: 2 });
    expect(sync.synced.filter((path) => !path.endsWith('.tmp'))).toEqual([nested]);
  });

  it('syncs a new directory whose sync failed on the next write, before that write reports success', () => {
    dir = mkdtempSync(join(tmpdir(), 'json-file-'));
    const nested = join(dir, 'a', 'b');
    if (process.platform === 'win32') return;
    // Putting a's entry in its parent fails: the write throws, though both directories now exist.
    sync.failOnce = dir;
    expect(() => writeJsonFileAtomic(nested, 'record.json', { a: 1 })).toThrow('EIO');
    sync.synced = [];
    writeJsonFileAtomic(nested, 'record.json', { a: 2 });
    expect(sync.synced.filter((path) => !path.endsWith('.tmp'))).toEqual([dir, nested]);
    expect(readJsonRecordStrict(nested, 'record.json')).toEqual({ a: 2 });
    // Once on disk, it is not synced again.
    sync.synced = [];
    writeJsonFileAtomic(nested, 'record.json', { a: 3 });
    expect(sync.synced.filter((path) => !path.endsWith('.tmp'))).toEqual([nested]);
  });

  it('leaves a write elsewhere independent of a directory whose sync failed and which is gone', () => {
    dir = mkdtempSync(join(tmpdir(), 'json-file-'));
    if (process.platform === 'win32') return;
    const broken = join(dir, 'broken', 'state');
    // Putting state's entry in broken fails, then broken is removed: syncing it again could only fail.
    sync.failOnce = join(dir, 'broken');
    expect(() => writeJsonFileAtomic(broken, 'record.json', { a: 1 })).toThrow('EIO');
    rmSync(join(dir, 'broken'), { recursive: true, force: true });
    const healthy = join(dir, 'healthy');
    writeJsonFileAtomic(healthy, 'record.json', { a: 2 });
    expect(readJsonRecordStrict(healthy, 'record.json')).toEqual({ a: 2 });
  });

  it('throws, and leaves the previous file in place, when the contents cannot be put on disk', () => {
    dir = mkdtempSync(join(tmpdir(), 'json-file-'));
    writeJsonFileAtomic(dir, 'record.json', { a: 1 });
    sync.fail = true;
    expect(() => writeJsonFileAtomic(dir, 'record.json', { a: 2 })).toThrow('EIO');
    expect(JSON.parse(readFileSync(join(dir, 'record.json'), 'utf8'))).toEqual({ a: 1 });
    // Its own temporary file is cleaned up.
    expect(readdirSync(dir)).toEqual(['record.json']);
  });

  it('throws when the directory can\'t be synced after the rename, unless the caller takes that sync as best effort', () => {
    dir = mkdtempSync(join(tmpdir(), 'json-file-'));
    if (process.platform === 'win32') return;
    sync.failOnce = dir;
    expect(() => writeJsonFileAtomic(dir, 'record.json', { a: 1 })).toThrow('EIO');
    sync.failOnce = dir;
    writeJsonFileAtomic(dir, 'record.json', { a: 2 }, { bestEffortDirectorySync: true });
    expect(sync.failOnce).toBeNull();
    expect(readJsonRecordStrict(dir, 'record.json')).toEqual({ a: 2 });
    expect(readdirSync(dir)).toEqual(['record.json']);
    // The contents still have to reach the disk: only the directory sync is best effort.
    sync.fail = true;
    expect(() => writeJsonFileAtomic(dir, 'record.json', { a: 3 }, { bestEffortDirectorySync: true })).toThrow('EIO');
    expect(readJsonRecordStrict(dir, 'record.json')).toEqual({ a: 2 });
  });

  it('writes through a temporary file of its own, so writers of one record never share one', () => {
    dir = mkdtempSync(join(tmpdir(), 'json-file-'));
    const seen = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      writeJsonFileAtomic(dir, 'record.json', { i });
      for (const file of readdirSync(dir)) seen.add(file);
    }
    expect([...seen]).toEqual(['record.json']);
    expect(readJsonRecordStrict(dir, 'record.json')).toEqual({ i: 4 });
  });

  it('writes a record whose name is close to the file system\'s 255-byte limit', () => {
    dir = mkdtempSync(join(tmpdir(), 'json-file-'));
    // The temporary file's name doesn't grow with the record's, so any name the file system takes can be written.
    const name = `${'r'.repeat(245)}.json`;
    writeJsonFileAtomic(dir, name, { a: 1 });
    expect(readJsonRecordStrict(dir, name)).toEqual({ a: 1 });
    expect(readdirSync(dir)).toEqual([name]);
  });
});

describe('readDurableJsonRecord', () => {
  it('reads a record and then syncs its directory, so what it read is on disk', () => {
    dir = mkdtempSync(join(tmpdir(), 'json-file-'));
    writeJsonFileAtomic(dir, 'record.json', { a: 1 });
    sync.synced = [];
    expect(readDurableJsonRecord(dir, 'record.json')).toEqual({ a: 1 });
    if (process.platform !== 'win32') expect(sync.synced).toEqual([dir]);
    // A record whose directory sync fails is not taken as read.
    if (process.platform !== 'win32') {
      sync.failOnce = dir;
      expect(() => readDurableJsonRecord(dir, 'record.json')).toThrow('EIO');
    }
    expect(readDurableJsonRecord(dir, 'missing.json')).toBeUndefined();
    expect(readDurableJsonRecord(join(dir, 'missing'), 'record.json')).toBeUndefined();
  });
});
