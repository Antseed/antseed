import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStartDevServerTool } from './dev-tools.js';

/** Answers with its version; `slow` takes a moment to shut down, `stubborn` ignores SIGTERM. */
const SERVER_SOURCE = `
import { createServer } from 'node:http';
const [version, port, onTerm] = process.argv.slice(2);
if (onTerm === 'slow') process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300));
if (onTerm === 'stubborn') process.on('SIGTERM', () => {});
const server = createServer((_request, response) => response.end(version));
server.listen(Number(port), '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port));
`;

type Started = { text: string; url: string; pid: number };

async function devServerFolder(t: TestContext) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'antseed-dev-server-'));
  await writeFile(path.join(cwd, 'server.mjs'), SERVER_SOURCE);
  const pids: number[] = [];
  t.after(async () => {
    for (const pid of pids) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* already stopped */ }
    }
    await rm(cwd, { recursive: true, force: true });
  });
  const tool = createStartDevServerTool();
  return {
    async start(command: string, port?: number, signal?: AbortSignal): Promise<Started> {
      const result = await tool.execute('call', { command, cwd, ...(port ? { port } : {}) }, signal, undefined, {} as never);
      const { url, pid } = result.details as { url: string; pid: number };
      pids.push(pid);
      return { text: (result.content[0] as { text: string }).text, url, pid };
    },
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => { server.close(resolve); });
  return port;
}

const answer = async (url: string) => (await fetch(url)).text();

test('each new dev server in a folder replaces the one before it', { skip: process.platform === 'win32' }, async (t) => {
  const folder = await devServerFolder(t);
  const started: Started[] = [];
  for (const version of ['v1', 'v2', 'v3']) {
    started.push(await folder.start(`node server.mjs ${version} 0`));
    // Leaves time for the replaced server's exit to be noticed.
    await delay(200);
  }
  assert.deepEqual(started.map(({ pid }) => isAlive(pid)), [false, false, true]);
  assert.equal(await answer(started[2]!.url), 'v3');
});

test('a dev server restarted on its port is the one that answers', { skip: process.platform === 'win32' }, async (t) => {
  const folder = await devServerFolder(t);
  const port = await freePort();
  // The shell goes at once on SIGTERM; the server it started holds the port a little longer.
  await folder.start(`cd . && node server.mjs v1 ${port} slow; true`, port);
  const restarted = await folder.start(`node server.mjs v2 ${port}`, port);
  assert.match(restarted.text, /^Dev server running at/);
  assert.equal(await answer(restarted.url), 'v2');
});

test('a dev server that ignores SIGTERM is killed when it is replaced', { skip: process.platform === 'win32' }, async (t) => {
  const folder = await devServerFolder(t);
  const port = await freePort();
  await folder.start(`node server.mjs v1 ${port} stubborn`, port);
  const restarted = await folder.start(`node server.mjs v2 ${port}`, port);
  assert.equal(await answer(restarted.url), 'v2');
});

test('two starts at once leave one dev server running', { skip: process.platform === 'win32' }, async (t) => {
  const folder = await devServerFolder(t);
  const first = await folder.start('node server.mjs v1 0');
  const abort = new AbortController();
  const starts = ['v2', 'v3'].map((version) => folder.start(`node server.mjs ${version} 0`, undefined, abort.signal));
  await Promise.race(starts);
  // The start whose server was replaced would go on waiting for its output.
  abort.abort();
  const both = await Promise.all(starts);
  assert.equal(isAlive(first.pid), false);
  assert.equal(both.filter(({ pid }) => isAlive(pid)).length, 1);
});

test('a start during a restart waits for the old dev server too', { skip: process.platform === 'win32' }, async (t) => {
  const folder = await devServerFolder(t);
  const port = await freePort();
  await folder.start(`cd . && node server.mjs v1 ${port} slow; true`, port);
  const answers: string[] = [];
  const starts = ['v2', 'v3'].map(async (version, index) => {
    // The second start finds v1's shell gone and its server still answering.
    await delay(index * 100);
    const { url } = await folder.start(`node server.mjs ${version} ${port}`, port);
    answers.push(await answer(url));
  });
  await Promise.all(starts);
  assert.deepEqual(answers, ['v3', 'v3']);
});

test('a restart cancelled while the old dev server stops starts nothing', { skip: process.platform === 'win32' }, async (t) => {
  const folder = await devServerFolder(t);
  const port = await freePort();
  const first = await folder.start(`node server.mjs v1 ${port} slow`, port);
  const abort = new AbortController();
  const restart = folder.start(`node server.mjs v2 ${port}`, port, abort.signal);
  await delay(100);
  abort.abort();
  const cancelled = await restart;
  assert.equal(cancelled.pid, undefined);
  assert.match(cancelled.text, /^Cancelled/);
  assert.equal(isAlive(first.pid), false);
});

test('a restart fails while the old dev server cannot be stopped', { skip: process.platform === 'win32' }, async (t) => {
  const folder = await devServerFolder(t);
  const first = await folder.start('node server.mjs v1 0');
  // A process stuck in the kernel outlives SIGKILL.
  const kill = t.mock.method(process, 'kill', () => true);
  const failed = await folder.start('node server.mjs v2 0');
  kill.mock.restore();
  assert.equal(failed.pid, undefined);
  assert.match(failed.text, /did not stop/);
  assert.equal(await answer(first.url), 'v1');

  // It is still known, so the next start replaces it.
  await folder.start('node server.mjs v3 0');
  assert.equal(isAlive(first.pid), false);
});
