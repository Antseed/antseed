import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

  function withPath(path: string | undefined, run: () => void): void {
    const originalPath = process.env['PATH'];
    if (path === undefined) delete process.env['PATH'];
    else process.env['PATH'] = path;
    try {
      run();
    } finally {
      process.env['PATH'] = originalPath;
    }
  }

  it.skipIf(process.platform === 'win32')('looks an empty PATH entry up in the current working directory, as spawn does', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'cwd-tool'), '#!/bin/sh\n', { mode: 0o755 });
    const originalCwd = process.cwd();
    process.chdir(dir);
    try {
      withPath(':/nonexistent', () => expect(resolveExecutablePath('cwd-tool')).toBe(join(process.cwd(), 'cwd-tool')));
      withPath(undefined, () => expect(resolveExecutablePath('cwd-tool')).toBeNull());
    } finally {
      process.chdir(originalCwd);
    }
  });

  it.skipIf(process.platform === 'win32')('passes over a directory named like the command', () => {
    const first = tempDir();
    const second = tempDir();
    mkdirSync(join(first, 'shadowed-tool'));
    writeFileSync(join(second, 'shadowed-tool'), '#!/bin/sh\n', { mode: 0o755 });
    withPath(`${first}:${second}`, () => expect(resolveExecutablePath('shadowed-tool')).toBe(join(second, 'shadowed-tool')));
  });

  it('returns null for a bare name not found on PATH', () => {
    expect(resolveExecutablePath('definitely-not-a-real-binary-xyz')).toBeNull();
  });
});
