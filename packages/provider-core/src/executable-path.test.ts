import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveExecutablePath } from './executable-path.js';

describe('resolveExecutablePath', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'executable-path-'));
    dirs.push(dir);
    return dir;
  }

  it('resolves a path with a separator relative to the current working directory', () => {
    const dir = tempDir();
    const path = join(dir, 'tool');
    writeFileSync(path, '#!/bin/sh\n', { mode: 0o755 });
    expect(resolveExecutablePath(path)).toBe(path);
  });

  it('looks a bare name up on PATH', () => {
    const dir = tempDir();
    const path = join(dir, 'bare-name-tool');
    writeFileSync(path, '#!/bin/sh\n', { mode: 0o755 });
    chmodSync(path, 0o755);
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${dir}${process.platform === 'win32' ? ';' : ':'}${originalPath ?? ''}`;
    try {
      expect(resolveExecutablePath('bare-name-tool')).toBe(path);
    } finally {
      process.env['PATH'] = originalPath;
    }
  });

  it('returns null for a bare name not found on PATH', () => {
    expect(resolveExecutablePath('definitely-not-a-real-binary-xyz')).toBeNull();
  });
});
