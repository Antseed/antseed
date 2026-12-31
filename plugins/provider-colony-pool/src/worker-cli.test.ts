import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sealRequest } from '@antseed/node/worker-e2e';
import { Wallet } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { COLONY_POOL_PROTOCOL_VERSION, encodeBody, type WorkerFrame } from './protocol.js';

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
  async function run(engine: string, reached: (output: string, pidPath: string) => boolean, { signal = 'SIGTERM' as NodeJS.Signals | null, status = 0, poolUrl = 'ws://127.0.0.1:1', args = [] as string[], env = {} as Record<string, string> } = {}): Promise<void> {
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
      '--pool', poolUrl, ...args, '--services', 'test-service', '--key-file', join(root, 'key'),
      '--tensorfold-binary', binaryPath, '--tensorfold-model', 'org/repo',
      '--tensorfold-sha256', createHash('sha256').update(readFileSync(binaryPath)).digest('hex'),
    ], { env: { ...process.env, HOME: root, TMPDIR: root, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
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

  it('cleans up the same way when its terminal goes away (SIGHUP)', async () => {
    await run('', (_output, pidPath) => existsSync(pidPath) && readFileSync(pidPath, 'utf-8') !== '', { signal: 'SIGHUP' });
  }, 30_000);

  it('never sends the engine\'s requests to a proxy configured for the whole process', async () => {
    const proxied: string[] = [];
    const proxy = createServer((req, res) => { proxied.push(`${req.method} ${req.url}`); res.writeHead(502).end(); });
    proxy.on('connect', (req, socket) => { proxied.push(`CONNECT ${req.url}`); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

    // A free pool of one request, sealed as a buyer would once the worker offers its service.
    const pool = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => pool.once('listening', resolve));
    let answer = '';
    pool.on('connection', (ws) => {
      let hello: Extract<WorkerFrame, { t: 'hello' }> | undefined;
      let sent = false;
      ws.on('message', (data) => {
        const frame = JSON.parse(String(data)) as WorkerFrame;
        if (frame.t === 'hello') {
          hello = frame;
          const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
          ws.send(JSON.stringify({ t: 'welcome', workerId: hello.address, accepted: ['test-service'], rejected: [], workerShareBps: 9000, prices: { 'test-service': free } }));
        } else if (frame.t === 'services' && frame.services.length > 0 && !sent) {
          sent = true;
          const buyer = Wallet.createRandom();
          void sealRequest({
            body: new TextEncoder().encode(JSON.stringify({ model: 'test-service', messages: [{ role: 'user', content: 'hi' }] })),
            worker: hello!.address,
            workerKey: hello!.encryption!.key,
            buyer: { address: buyer.address, signMessage: (message) => buyer.signMessage(message) },
          }).then(({ body }) => ws.send(JSON.stringify({ t: 'request', id: 'one', method: 'POST', path: '/v1/chat/completions', headers: {}, body: encodeBody(body) })));
        } else if (frame.t === 'response-end' || frame.t === 'response-error') {
          answer = frame.t === 'response-error' ? frame.message : 'answered';
        }
      });
      ws.send(JSON.stringify({ t: 'challenge', version: COLONY_POOL_PROTOCOL_VERSION, pool: 'test', nonce: 'n', seller: `0x${'00'.repeat(19)}aa` }));
    });

    const engine = `require('node:http').createServer((req, res) => {
  console.log('engine got ' + req.method + ' ' + req.url);
  res.setHeader('content-type', 'application/json');
  res.end(req.url === '/health' ? '{"status":"ok"}' : '{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}');
}).listen(socketPath, () => fs.chmodSync(socketPath, 0o600));`;
    // All but the chain RPC (port 1): the worker has nothing else to reach over HTTP.
    const toEngine = (): string[] => proxied.filter((line) => !/127\.0\.0\.1:1(\/|$)/.test(line));
    try {
      await run(engine, () => answer !== '' || toEngine().length > 0, {
        poolUrl: `ws://127.0.0.1:${(pool.address() as AddressInfo).port}`,
        args: ['--rpc-url', 'http://127.0.0.1:1'],
        env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, NO_PROXY: '', no_proxy: '' },
      });
      expect(toEngine()).toEqual([]);
      expect(answer).toBe('answered');
    } finally {
      pool.close();
      proxy.close();
    }
  }, 30_000);

  it('exits with a failure status, leaving nothing, when the engine dies on its own', async () => {
    const engine = `require('node:http').createServer((req, res) => { res.end('{"status":"ok"}'); if (req.url === '/health') setTimeout(() => process.exit(3), 200); }).listen(socketPath, () => fs.chmodSync(socketPath, 0o600));`;
    await run(engine, (output) => output.includes('compute window ready'), { signal: null, status: 1 });
  }, 30_000);
});
