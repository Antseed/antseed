import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
/** Runs the TypeScript source directly, with the runner vitest itself uses. */
const VITE_NODE = join(dirname(require.resolve('vite-node/package.json', { paths: [dirname(require.resolve('vitest/package.json'))] })), 'vite-node.mjs');

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('antseed-pool-worker shutdown', () => {
  let root: string | undefined;
  let enginePid: number | undefined;

  afterEach(() => {
    if (enginePid !== undefined && alive(enginePid)) process.kill(enginePid, 'SIGKILL');
    enginePid = undefined;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /**
   * Starts the worker on a stand-in engine that runs `engine` after writing its process ID,
   * waits until `reached`, sends the worker alone a SIGTERM (unless `signal` is null: then it
   * must end by itself), and checks its exit status and that nothing is left.
   */
  async function run(engine: string, reached: (output: string, pidPath: string) => boolean, { signal = 'SIGTERM' as NodeJS.Signals | null, status = 0 } = {}): Promise<void> {
    root = mkdtempSync(join(tmpdir(), 'cp-cli-'));
    const pidPath = join(root, 'engine.pid');
    const binaryPath = join(root, 'fake-engine');
    writeFileSync(binaryPath, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
const socketPath = process.argv[process.argv.indexOf('--unix-socket') + 1];
${engine}
setInterval(() => {}, 1000);
`);
    chmodSync(binaryPath, 0o755);
    const worker = spawn(process.execPath, [
      VITE_NODE, fileURLToPath(new URL('./worker-cli.ts', import.meta.url)), '--',
      '--pool', 'ws://127.0.0.1:1', '--services', 'test-service', '--key-file', join(root, 'key'),
      '--tensorfold-binary', binaryPath, '--tensorfold-model', 'org/repo',
      '--tensorfold-sha256', createHash('sha256').update(readFileSync(binaryPath)).digest('hex'),
    ], { env: { ...process.env, HOME: root, TMPDIR: root }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [worker.stdout, worker.stderr]) stream.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    const exited = new Promise<number | string | null>((resolve) => worker.once('exit', (code, signal) => resolve(code ?? signal)));
    try {
      await vi.waitFor(() => expect(reached(output, pidPath), output).toBe(true), { timeout: 15_000, interval: 20 });
      enginePid = Number(readFileSync(pidPath, 'utf-8'));
      if (signal) worker.kill(signal);
      expect(await exited, output).toBe(status);
    } finally {
      worker.kill('SIGKILL');
    }
    expect(alive(enginePid)).toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith('colony-tf-'))).toEqual([]);
  }

  it('kills the engine and removes its files on a SIGTERM before the socket exists', async () => {
    await run('', (_output, pidPath) => existsSync(pidPath) && readFileSync(pidPath, 'utf-8') !== '');
  }, 30_000);

  it('kills the engine and removes its files on a SIGTERM while the engine is not yet ready', async () => {
    // The socket is up, but /health never answers.
    const engine = `require('node:http').createServer(() => console.log('probed')).listen(socketPath, () => fs.chmodSync(socketPath, 0o600));`;
    await run(engine, (output) => output.includes('[tensorfold] probed'));
  }, 30_000);

  it('exits with a failure status, leaving nothing, when the engine dies on its own', async () => {
    const engine = `require('node:http').createServer((req, res) => { res.end('{"status":"ok"}'); if (req.url === '/health') setTimeout(() => process.exit(3), 200); }).listen(socketPath, () => fs.chmodSync(socketPath, 0o600));`;
    await run(engine, (output) => output.includes('compute window ready'), { signal: null, status: 1 });
  }, 30_000);
});
