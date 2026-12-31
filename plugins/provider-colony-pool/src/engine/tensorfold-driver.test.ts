import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter as pathDelimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { TensorFoldEngine } from './tensorfold-driver.js';

const require = createRequire(import.meta.url);
/** Runs TypeScript source in a process of its own, with the runner vitest itself uses. */
const VITE_NODE = join(dirname(require.resolve('vite-node/package.json', { paths: [dirname(require.resolve('vitest/package.json'))] })), 'vite-node.mjs');

/** Polls `predicate` until it is true, or throws once `timeoutMs` passes without one. */
async function waitUntil(predicate: () => boolean, timeoutMs = 2_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the condition to become true');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * A stand-in for the real `tensorfold-native` binary: a tiny Node script that
 * answers `serve <model> --unix-socket <path> [--name NAME]` the way the real
 * engine's own `--unix-socket` flag does (owner-only socket, `GET /health`),
 * so this plugin's spawn-and-verify plumbing is exercised without
 * needing the real binary or a GPU, which this sandbox has neither of.
 */
const FAKE_ENGINE_SCRIPT = `#!/usr/bin/env node
const http = require('node:http');
const fs = require('node:fs');
const args = process.argv.slice(2);
const socketIndex = args.indexOf('--unix-socket');
const socketPath = args[socketIndex + 1];
const nameIndex = args.indexOf('--name');
const name = nameIndex === -1 ? 'local-model' : args[nameIndex + 1];
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/health') {
    res.end(JSON.stringify({ status: 'ok', model: name, max_batch_size: 1, backend: 'cuda' }));
  } else {
    res.statusCode = 404;
    res.end('{}');
  }
});
server.listen(socketPath, () => {
  fs.chmodSync(socketPath, 0o600);
  console.log('listening');
});
process.on('SIGTERM', () => process.exit(0));
`;

/** A chat request's answer from the engine, read whole. */
async function chat(target: TensorFoldEngine, body = '{}'): Promise<{ status: number; text: string }> {
  const res = await target.chat({ body, accept: 'application/json', signal: AbortSignal.timeout(5_000) });
  let text = '';
  for await (const chunk of res.body ?? []) text += Buffer.from(chunk).toString();
  return { status: res.status, text };
}

/** The engine's private runtime directories (`colony-tf-*`) currently under the system temp root. */
function runtimeDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('colony-tf-')).map((name) => join(tmpdir(), name));
}

async function sha256File(path: string): Promise<string> {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * Whether the process with this ID can still run. A zombie cannot, though its
 * ID stays taken until whoever adopted it reaps it, so `kill(pid, 0)` alone
 * would not do. Linux is read from `/proc`, since `ps` may not be installed.
 */
function running(pid: number): boolean {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
      // The state follows the command name, which is in parentheses and may hold any character.
      return stat.charAt(stat.lastIndexOf(')') + 2) !== 'Z';
    } catch (err) {
      if (['ENOENT', 'ESRCH'].includes((err as NodeJS.ErrnoException).code ?? '')) return false;
      throw err;
    }
  }
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8' });
  if (ps.error) throw ps.error;
  const state = ps.stdout.trim();
  return state !== '' && !state.startsWith('Z');
}

/** A stand-in engine that writes its process ID to `pidPath` and then never creates its socket. */
function writeHangingBinary(dir: string, name: string, pidPath: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function writeFakeBinary(dir: string, name = 'fake-tensorfold-native'): string {
  const path = join(dir, name);
  writeFileSync(path, FAKE_ENGINE_SCRIPT, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

describe('TensorFoldEngine', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tensorfold-engine-'));
  let engine: TensorFoldEngine | undefined;
  afterEach(async () => {
    await engine?.stop();
    engine = undefined;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('spawns a verified binary, waits for its socket, and sends chat requests over it', async () => {
    const binaryPath = writeFakeBinary(dir);
    const expectedSha256 = await sha256File(binaryPath);
    engine = await TensorFoldEngine.start({
      binaryPath,
      expectedSha256,
      model: 'org/repo',
      extraArgs: ['--name', 'local-model'],
    });
    await expect(chat(engine)).resolves.toEqual({ status: 404, text: '{}' });
  });

  it('passes on none of the settings that log requests or swap libraries', async () => {
    const envPath = join(dir, 'engine-env.json');
    const binaryPath = writeFakeBinary(dir, 'env-binary');
    writeFileSync(binaryPath, FAKE_ENGINE_SCRIPT.replace(
      "console.log('listening');",
      `require('node:fs').writeFileSync(${JSON.stringify(envPath)}, JSON.stringify(process.env));`,
    ));
    const unwanted = ['TENSORFOLD_REQUEST_LOG', 'TENSORFOLD_CUDA_KERNELS', 'TF_EXPERIMENTAL', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'COLONY_UNRELATED_SECRET'];
    for (const name of unwanted) vi.stubEnv(name, '');
    vi.stubEnv('CUDA_VISIBLE_DEVICES', '1');
    try {
      engine = await TensorFoldEngine.start({ binaryPath, expectedSha256: await sha256File(binaryPath), model: 'org/repo' });
    } finally {
      vi.unstubAllEnvs();
    }
    await waitUntil(() => existsSync(envPath) && readFileSync(envPath, 'utf-8') !== '');
    const env = JSON.parse(readFileSync(envPath, 'utf-8')) as Record<string, string>;
    expect(env['CUDA_VISIBLE_DEVICES']).toBe('1');
    expect(env['HOME']).toBe(process.env['HOME']);
    for (const name of unwanted) expect(env).not.toHaveProperty(name);
  });

  it('stops logging the engine\'s output once it reports ready, so no prompt it quotes is logged', async () => {
    const binaryPath = writeFakeBinary(dir, 'quoting-binary');
    writeFileSync(binaryPath, FAKE_ENGINE_SCRIPT.replace(
      "if (req.url === '/health') {",
      "if (req.method === 'POST') { let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { console.log('warning: ' + body); console.error('error: ' + body); setTimeout(() => res.end('{}'), 100); }); return; } if (req.url === '/health') {",
    ));
    const lines: string[] = [];
    engine = await TensorFoldEngine.start({ binaryPath, expectedSha256: await sha256File(binaryPath), model: 'org/repo', log: (line) => lines.push(line) });
    await waitUntil(() => lines.includes('[tensorfold] listening'));
    await engine.capabilities();
    await chat(engine, 'my private prompt');
    expect(lines).toEqual(['[tensorfold] listening']);
  });

  it('answers with no local path when the engine cannot be reached, since the pool reads the error', async () => {
    const binaryPath = writeFakeBinary(dir, 'gone-binary');
    engine = await TensorFoldEngine.start({ binaryPath, expectedSha256: await sha256File(binaryPath), model: 'org/repo' });
    await engine.stop();
    await expect(chat(engine)).rejects.toThrow(/^Could not get an answer from the local engine$/);
  });

  it('kills the engine when the worker process dies without stopping it', async () => {
    const pidPath = join(dir, 'reaped.pid');
    const binaryPath = writeFakeBinary(dir, 'reaped-binary');
    writeFileSync(binaryPath, FAKE_ENGINE_SCRIPT
      .replace("process.on('SIGTERM'", `fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));\nprocess.on('SIGTERM'`)
      // No output: a broken pipe to the dead parent must not be what ends it.
      .replace("console.log('listening');", ''));
    const script = join(dir, 'crashing-worker.ts');
    writeFileSync(script, `import { TensorFoldEngine } from ${JSON.stringify(fileURLToPath(new URL('./tensorfold-driver.ts', import.meta.url)))};
void TensorFoldEngine.start({ binaryPath: ${JSON.stringify(binaryPath)}, expectedSha256: '${await sha256File(binaryPath)}', model: 'org/repo' })
  .then(() => setTimeout(() => { throw new Error('boom'); }, 50));
`);
    // Its engine's directory stays behind, so it gets a temp root of its own (short: a socket path is limited).
    const tmp = mkdtempSync(join(tmpdir(), 'cr-'));
    const crashed = spawnSync(process.execPath, [VITE_NODE, '--root', fileURLToPath(new URL('../..', import.meta.url)), script], { env: { ...process.env, TMPDIR: tmp }, encoding: 'utf-8', timeout: 20_000 });
    expect(crashed.stderr).toContain('boom');
    const pid = Number(readFileSync(pidPath, 'utf-8'));
    try {
      await waitUntil(() => !running(pid));
    } finally {
      if (running(pid)) process.kill(pid, 'SIGKILL');
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it('counts a zombie as no longer running', async () => {
    // A parent that reaps nothing while it blocks reading its input, then reaps its child and exits.
    const parent = spawn(process.execPath, ['-e', `const fs = require('node:fs');
const child = require('node:child_process').spawn('sleep', ['30'], { stdio: 'ignore' });
fs.writeSync(1, String(child.pid));
fs.readFileSync(0);`], { stdio: ['pipe', 'pipe', 'ignore'] });
    const reaped = new Promise((resolve) => parent.once('exit', resolve));
    const pid = Number(await new Promise((resolve) => parent.stdout.once('data', resolve)));
    try {
      process.kill(pid, 'SIGKILL');
      await waitUntil(() => !running(pid));
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      parent.stdin.end();
      await reaped;
    }
    expect(running(pid)).toBe(false);
  });

  it('reports capabilities probed over the engine\'s own Unix socket', async () => {
    const binaryPath = writeFakeBinary(dir);
    const expectedSha256 = await sha256File(binaryPath);
    engine = await TensorFoldEngine.start({
      binaryPath,
      expectedSha256,
      model: 'org/repo',
      extraArgs: ['--name', 'local-model'],
    });
    await expect(engine.capabilities()).resolves.toMatchObject({ ready: true, backend: 'cuda', model: 'local-model', maxParallel: 1 });
  });

  it('refuses to spawn a binary whose SHA-256 does not match, and never execs it', async () => {
    const binaryPath = writeFakeBinary(dir, 'marker-binary');
    const markerPath = join(dir, 'ran');
    const script = readFileSync(binaryPath, 'utf-8').replace("console.log('listening');", `console.log('listening'); require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran');`);
    writeFileSync(binaryPath, script, { mode: 0o755 });
    await expect(TensorFoldEngine.start({
      binaryPath,
      expectedSha256: '0'.repeat(64),
      model: 'org/repo',
    })).rejects.toThrow(/Refusing to run/);
    expect(() => readFileSync(markerPath)).toThrow();
  });

  it('takes a bare name as a file path, never looking it up on PATH', async () => {
    const pathDir = mkdtempSync(join(dir, 'on-path-'));
    const name = 'only-on-path-tensorfold-native';
    const expectedSha256 = await sha256File(writeFakeBinary(pathDir, name));
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${pathDir}${pathDelimiter}${originalPath ?? ''}`;
    try {
      // Kept if it does start, so the afterEach stops it.
      const start = TensorFoldEngine.start({ binaryPath: name, expectedSha256, model: 'org/repo' }).then((started) => { engine = started; });
      await expect(start).rejects.toThrow(/ENOENT/);
    } finally {
      process.env['PATH'] = originalPath;
    }
  });

  it('opens the file the filesystem means by a `..` that follows a symlink', async () => {
    const base = mkdtempSync(join(dir, 'symlink-'));
    mkdirSync(join(base, 'releases', 'v1'), { recursive: true });
    symlinkSync(join(base, 'releases', 'v1'), join(base, 'current'));
    const expectedSha256 = await sha256File(writeFakeBinary(join(base, 'releases'), 'engine-binary'));
    // Written out by hand: `join` would collapse `current/..` to `base` before the filesystem saw it.
    const binaryPath = `${relative(process.cwd(), base)}/current/../engine-binary`;
    engine = await TensorFoldEngine.start({ binaryPath, expectedSha256, model: 'org/repo' });
    await expect(engine.capabilities()).resolves.toMatchObject({ ready: true });
  });

  it('says to move TMPDIR when the system refuses to execute the verified copy', async () => {
    // An interpreter without execute permission makes exec fail with EACCES, as a noexec mount does.
    const interpreter = join(dir, 'not-executable');
    writeFileSync(interpreter, '', { mode: 0o600 });
    const binaryPath = join(dir, 'refused-binary');
    writeFileSync(binaryPath, `#!${interpreter}\n`, { mode: 0o755 });
    const before = runtimeDirs();
    await expect(TensorFoldEngine.start({ binaryPath, expectedSha256: await sha256File(binaryPath), model: 'org/repo' }))
      .rejects.toThrow(/noexec, set TMPDIR/);
    expect(runtimeDirs()).toEqual(before);
  });

  it('keeps the binary and an owner-only socket in one private directory, and stop() removes it', async () => {
    const binaryPath = writeFakeBinary(dir);
    const expectedSha256 = await sha256File(binaryPath);
    const before = runtimeDirs();
    engine = await TensorFoldEngine.start({ binaryPath, expectedSha256, model: 'org/repo' });
    const created = runtimeDirs().filter((d) => !before.includes(d));
    expect(created).toHaveLength(1);
    const [runtimeDir] = created as [string];
    expect(dirname(engine.socketPath)).toBe(runtimeDir);
    expect(statSync(runtimeDir).mode & 0o777).toBe(0o700);
    expect(statSync(engine.socketPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(runtimeDir).sort()).toEqual(['engine.sock', 'tensorfold-native']);
    await engine.stop();
    engine = undefined;
    expect(existsSync(runtimeDir)).toBe(false);
  });

  it('stages a private copy before spawning, so changing the original binary afterward does not affect an already-running engine', async () => {
    // Reproduces the TOCTOU directly: the old code hashed `binaryPath`, then separately reopened
    // that same path to spawn it, leaving a window in which the two reads could land on different
    // bytes. Staging reads the source exactly once and runs only the copy it wrote from that read,
    // so swapping the original afterward can no longer change what the already-spawned engine is.
    const binaryPath = writeFakeBinary(dir, 'toctou-binary');
    const expectedSha256 = await sha256File(binaryPath);
    engine = await TensorFoldEngine.start({ binaryPath, expectedSha256, model: 'org/repo' });
    await expect(engine.capabilities()).resolves.toMatchObject({ ready: true });
    writeFileSync(binaryPath, '#!/usr/bin/env node\nprocess.exit(1);\n', { mode: 0o755 });
    await expect(engine.capabilities()).resolves.toMatchObject({ ready: true });
  });

  it('refuses a mismatched or malformed digest, leaving no directory behind', async () => {
    const binaryPath = writeFakeBinary(dir, 'cleanup-mismatch-binary');
    const before = runtimeDirs();
    await expect(TensorFoldEngine.start({ binaryPath, expectedSha256: '0'.repeat(64), model: 'org/repo' }))
      .rejects.toThrow(/staged copy's SHA-256/);
    await expect(TensorFoldEngine.start({ binaryPath, expectedSha256: 'not-hex', model: 'org/repo' }))
      .rejects.toThrow(/64 lowercase hex characters/);
    expect(runtimeDirs()).toEqual(before);
  });

  it('kills the engine and removes its directory when the start is aborted while waiting for the socket', async () => {
    const pidPath = join(dir, 'hanging.pid');
    const binaryPath = writeHangingBinary(dir, 'hanging-binary', pidPath);
    const expectedSha256 = await sha256File(binaryPath);
    const before = runtimeDirs();
    const controller = new AbortController();
    const started = TensorFoldEngine.start({ binaryPath, expectedSha256, model: 'org/repo', signal: controller.signal });
    const rejected = expect(started).rejects.toThrow(/abort/i);
    await waitUntil(() => existsSync(pidPath) && readFileSync(pidPath, 'utf-8') !== '');
    controller.abort();
    await rejected;
    expect(running(Number(readFileSync(pidPath, 'utf-8')))).toBe(false);
    expect(runtimeDirs()).toEqual(before);
  });

  it('never spawns for a start that was already aborted', async () => {
    const binaryPath = writeHangingBinary(dir, 'aborted-binary', join(dir, 'aborted.pid'));
    const expectedSha256 = await sha256File(binaryPath);
    const before = runtimeDirs();
    await expect(TensorFoldEngine.start({ binaryPath, expectedSha256, model: 'org/repo', signal: AbortSignal.abort() })).rejects.toThrow(/abort/i);
    expect(existsSync(join(dir, 'aborted.pid'))).toBe(false);
    expect(runtimeDirs()).toEqual(before);
  });

  it('stops while an answer is still streaming, and a second stop() waits for the same teardown', async () => {
    const binaryPath = writeFakeBinary(dir, 'streaming-binary');
    writeFileSync(binaryPath, FAKE_ENGINE_SCRIPT.replace(
      "if (req.url === '/health') {",
      "if (req.method === 'POST') { res.write('data'); return; } if (req.url === '/health') {",
    ));
    engine = await TensorFoldEngine.start({ binaryPath, expectedSha256: await sha256File(binaryPath), model: 'org/repo' });
    const res = await engine.chat({ body: '{}', accept: 'text/event-stream', signal: AbortSignal.timeout(10_000) });
    const answer = (async () => { for await (const _chunk of res.body!) { /* until cut off */ } })().catch(() => {});
    const runtimeDir = dirname(engine.socketPath);
    const first = engine.stop();
    await engine.stop();
    expect(existsSync(runtimeDir)).toBe(false);
    await first;
    await answer;
    engine = undefined;
  });

  it('calls onUnexpectedExit, after already cleaning up, when the engine process exits on its own', async () => {
    const binaryPath = writeFakeBinary(dir, 'crash-binary');
    const crashingScript = FAKE_ENGINE_SCRIPT.replace(
      "if (req.url === '/health') {",
      "if (req.method === 'POST') { res.end('{}'); setImmediate(() => process.exit(1)); return; } if (req.url === '/health') {",
    );
    writeFileSync(binaryPath, crashingScript, { mode: 0o755 });
    const expectedSha256 = await sha256File(binaryPath);
    let unexpectedExitError: Error | undefined;
    engine = await TensorFoldEngine.start({
      binaryPath,
      expectedSha256,
      model: 'org/repo',
      onUnexpectedExit: (err) => { unexpectedExitError = err; },
    });
    await chat(engine).catch(() => {});
    await waitUntil(() => unexpectedExitError !== undefined);
    expect(unexpectedExitError?.message).toMatch(/exited unexpectedly/);
    // Already torn down by the time the callback fires: nothing left behind to clean up.
    expect(existsSync(dirname(engine.socketPath))).toBe(false);
  });

  it('never calls onUnexpectedExit for a deliberate stop()', async () => {
    const binaryPath = writeFakeBinary(dir, 'deliberate-stop-binary');
    const expectedSha256 = await sha256File(binaryPath);
    let unexpectedExitCalled = false;
    engine = await TensorFoldEngine.start({
      binaryPath,
      expectedSha256,
      model: 'org/repo',
      onUnexpectedExit: () => { unexpectedExitCalled = true; },
    });
    await engine.stop();
    engine = undefined;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(unexpectedExitCalled).toBe(false);
  });
});
