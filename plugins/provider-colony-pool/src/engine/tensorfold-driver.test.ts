import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter as pathDelimiter, dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { resolveBinaryPath, TensorFoldEngine } from './tensorfold-driver.js';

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
 * so this plugin's spawn-and-verify-and-bridge plumbing is exercised without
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

/** The engine's private runtime directories (`colony-tf-*`) currently under the system temp root. */
function runtimeDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('colony-tf-')).map((name) => join(tmpdir(), name));
}

async function sha256File(path: string): Promise<string> {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Whether a process with this ID is still there. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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

  it('spawns a verified binary, waits for its socket, and bridges it to a loopback HTTP origin', async () => {
    const binaryPath = writeFakeBinary(dir);
    const expectedSha256 = await sha256File(binaryPath);
    const socketPath = join(dir, 'engine.sock');
    engine = await TensorFoldEngine.start({
      binaryPath,
      expectedSha256,
      model: 'org/repo',
      socketPath,
      extraArgs: ['--name', 'local-model'],
    });
    expect(engine.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const res = await fetch(`${engine.baseUrl}/health`, { headers: engine.bridgeHeaders });
    expect(await res.json()).toMatchObject({ status: 'ok', model: 'local-model' });
  });

  it('refuses a request to the bridge without the per-start auth header, before it reaches the engine', async () => {
    const binaryPath = writeFakeBinary(dir, 'auth-check-binary');
    const expectedSha256 = await sha256File(binaryPath);
    engine = await TensorFoldEngine.start({ binaryPath, expectedSha256, model: 'org/repo' });
    const unauthenticated = await fetch(`${engine.baseUrl}/health`);
    expect(unauthenticated.status).toBe(403);
    const wrongToken = await fetch(`${engine.baseUrl}/health`, { headers: { 'x-colony-engine-bridge-token': 'not-the-token' } });
    expect(wrongToken.status).toBe(403);
    const authenticated = await fetch(`${engine.baseUrl}/health`, { headers: engine.bridgeHeaders });
    expect(authenticated.status).toBe(200);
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

  it('verifies and spawns the same resolved executable for a bare name, not whatever a separate cwd-relative hash happened to open', async () => {
    // Reproduces the gap directly: `verifyBinary` used to open a bare name as a
    // filesystem path (resolved against the current working directory), while
    // `spawn` searches PATH for the very same bare name, with no requirement
    // that the two land on the same file. Pin the hash of the file that is
    // only reachable via PATH, and put nothing of that name in the cwd at all:
    // the old code would fail to even open the file to hash it (ENOENT,
    // relative to the process cwd, not "Refusing to run"); the fixed code
    // resolves the same way `spawn` does and hashes and runs that one file.
    const pathDir = mkdtempSync(join(tmpdir(), 'tensorfold-path-'));
    const emptyCwd = mkdtempSync(join(tmpdir(), 'tensorfold-empty-cwd-'));
    const name = 'dupe-tensorfold-native';
    writeFakeBinary(pathDir, name);
    const expectedSha256 = await sha256File(join(pathDir, name));
    const originalCwd = process.cwd();
    const originalPath = process.env['PATH'];
    process.chdir(emptyCwd);
    process.env['PATH'] = `${pathDir}${pathDelimiter}${originalPath ?? ''}`;
    try {
      engine = await TensorFoldEngine.start({
        binaryPath: name,
        expectedSha256,
        model: 'org/repo',
      });
    } finally {
      process.chdir(originalCwd);
      process.env['PATH'] = originalPath;
    }
    const res = await fetch(`${engine.baseUrl}/health`, { headers: engine.bridgeHeaders });
    expect(await res.json()).toMatchObject({ status: 'ok' });
    rmSync(pathDir, { recursive: true, force: true });
    rmSync(emptyCwd, { recursive: true, force: true });
  });

  it('resolveBinaryPath resolves a bare name via PATH and a path with a separator relative to the cwd', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tensorfold-resolve-'));
    const name = 'resolve-check-binary';
    const path = writeFakeBinary(dir, name);
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${dir}${pathDelimiter}${originalPath ?? ''}`;
    try {
      expect(resolveBinaryPath(name)).toBe(path);
    } finally {
      process.env['PATH'] = originalPath;
    }
    expect(resolveBinaryPath(path)).toBe(path);
    expect(() => resolveBinaryPath('definitely-not-a-real-binary-xyz')).toThrow(/was not found on PATH/);
    rmSync(dir, { recursive: true, force: true });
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
    const before = await fetch(`${engine.baseUrl}/health`, { headers: engine.bridgeHeaders });
    expect(before.status).toBe(200);
    writeFileSync(binaryPath, '#!/usr/bin/env node\nprocess.exit(1);\n', { mode: 0o755 });
    const after = await fetch(`${engine.baseUrl}/health`, { headers: engine.bridgeHeaders });
    expect(after.status).toBe(200);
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
    expect(alive(Number(readFileSync(pidPath, 'utf-8')))).toBe(false);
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
      "if (req.url === '/stream') { res.write('data'); return; } if (req.url === '/health') {",
    ));
    engine = await TensorFoldEngine.start({ binaryPath, expectedSha256: await sha256File(binaryPath), model: 'org/repo' });
    const res = await fetch(`${engine.baseUrl}/stream`, { headers: engine.bridgeHeaders });
    const runtimeDir = dirname(engine.socketPath);
    const first = engine.stop();
    await engine.stop();
    expect(existsSync(runtimeDir)).toBe(false);
    await first;
    await res.text().catch(() => {});
    engine = undefined;
  });

  it('calls onUnexpectedExit, after already cleaning up, when the engine process exits on its own', async () => {
    const binaryPath = writeFakeBinary(dir, 'crash-binary');
    const crashingScript = FAKE_ENGINE_SCRIPT.replace(
      "if (req.url === '/health') {",
      "if (req.url === '/crash-now') { res.end('{}'); setImmediate(() => process.exit(1)); return; } if (req.url === '/health') {",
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
    await fetch(`${engine.baseUrl}/crash-now`, { headers: engine.bridgeHeaders }).catch(() => {});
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
