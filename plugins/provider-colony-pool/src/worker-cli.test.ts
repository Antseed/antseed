import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
/** Runs the TypeScript source directly, with the runner vitest itself uses. */
const VITE_NODE = join(dirname(require.resolve('vite-node/package.json', { paths: [dirname(require.resolve('vitest/package.json'))] })), 'vite-node.mjs');

describe('antseed-pool-worker', () => {
  let root: string;
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'cp-cli-')); });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const run = (...args: string[]) => spawnSync(process.execPath, [
    VITE_NODE, fileURLToPath(new URL('./worker-cli.ts', import.meta.url)), '--',
    '--pool', 'ws://127.0.0.1:1', '--services', 'test-service', '--key-file', join(root, 'key'), ...args,
  ], { env: { ...process.env, HOME: root }, encoding: 'utf-8', timeout: 20_000 });

  it('does not start without a sealed service', () => {
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('--sealed-service');
  }, 30_000);

  it('has no option that serves from a local model or an unsealed engine', () => {
    for (const option of ['--base-url', '--tensorfold-binary', '--ram-only']) {
      const result = run('--sealed-service', '127.0.0.1:1', option, 'x');
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/Unknown option|Unexpected argument/);
    }
  }, 60_000);
});
