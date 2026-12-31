import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { sha256File, TensorFoldEngine, verifyBinary } from './tensorfold-driver.js';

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

function writeFakeBinary(dir: string, name = 'fake-tensorfold-native'): string {
  const path = join(dir, name);
  writeFileSync(path, FAKE_ENGINE_SCRIPT, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

describe('sha256File / verifyBinary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tensorfold-verify-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('computes the SHA-256 of a file\'s bytes', async () => {
    const path = join(dir, 'file.bin');
    writeFileSync(path, 'hello world');
    const expected = createHash('sha256').update('hello world').digest('hex');
    await expect(sha256File(path)).resolves.toBe(expected);
  });

  it('accepts a binary whose SHA-256 matches the pinned value, case-insensitively', async () => {
    const path = writeFakeBinary(dir);
    const digest = await sha256File(path);
    await expect(verifyBinary(path, digest.toUpperCase())).resolves.toBeUndefined();
  });

  it('refuses a binary whose bytes do not match the pinned SHA-256', async () => {
    const path = writeFakeBinary(dir);
    const wrong = '0'.repeat(64);
    await expect(verifyBinary(path, wrong)).rejects.toThrow(/Refusing to run/);
  });

  it('refuses a binary that was tampered with after it was pinned', async () => {
    const path = writeFakeBinary(dir);
    const pinned = await sha256File(path);
    writeFileSync(path, `${FAKE_ENGINE_SCRIPT}\n// tampered\n`, { mode: 0o755 });
    await expect(verifyBinary(path, pinned)).rejects.toThrow(/Refusing to run/);
  });

  it('refuses a malformed expected digest', async () => {
    const path = writeFakeBinary(dir);
    await expect(verifyBinary(path, 'not-hex')).rejects.toThrow(/64 lowercase hex characters/);
  });
});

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
    const res = await fetch(`${engine.baseUrl}/health`);
    expect(await res.json()).toMatchObject({ status: 'ok', model: 'local-model' });
  });

  it('reports capabilities probed over the engine\'s own Unix socket', async () => {
    const binaryPath = writeFakeBinary(dir);
    const expectedSha256 = await sha256File(binaryPath);
    engine = await TensorFoldEngine.start({
      binaryPath,
      expectedSha256,
      model: 'org/repo',
      socketPath: join(dir, 'caps.sock'),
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
      socketPath: join(dir, 'refused.sock'),
    })).rejects.toThrow(/Refusing to run/);
    expect(() => readFileSync(markerPath)).toThrow();
  });

  it('leaves the socket owner-only, and stop() removes it', async () => {
    const binaryPath = writeFakeBinary(dir);
    const expectedSha256 = await sha256File(binaryPath);
    const socketPath = join(dir, 'owner-only.sock');
    engine = await TensorFoldEngine.start({ binaryPath, expectedSha256, model: 'org/repo', socketPath });
    const { statSync } = await import('node:fs');
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    await engine.stop();
    expect(() => statSync(socketPath)).toThrow();
    engine = undefined;
  });
});
