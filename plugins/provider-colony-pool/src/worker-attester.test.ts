import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { modelFilesDigest, verifyWorkerAttestation } from '@antseed/node/worker-e2e';
import { attestedWitnessFromSnapshot, checkpointFilesDigest, engineWitnessAttester, loadOrCreateAttestationKey, parseModelDirs, readEngineKey, readEngineWitness } from './worker-attester.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const WORKER = '0x00000000000000000000000000000000000000bb';
const ENCRYPTION_KEY = `04${'11'.repeat(64)}`;

describe('reference worker attester', () => {
  let dir: string;
  let server: Server | null = null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'colony-attester-'));
  });
  afterEach(async () => {
    rmSync(dir, { recursive: true, force: true });
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  });

  /** A TensorFold stand-in answering the witness route with `snapshot` (null: 404), counting reads and their keys. */
  async function engine(snapshot: () => Record<string, unknown> | null): Promise<{ url: string; keys: Array<string | undefined> }> {
    const keys: Array<string | undefined> = [];
    server = createServer((req, res) => {
      keys.push(req.headers.authorization);
      const body = req.url === '/v1/execution/witness' ? snapshot() : null;
      res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body ?? {}));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, keys };
  }

  it('digests a checkpoint\'s files as find -L | sort | shasum does, and hashes again only what changed', async () => {
    const checkpoint = join(dir, 'snapshot');
    mkdirSync(join(checkpoint, 'sub'), { recursive: true });
    writeFileSync(join(checkpoint, 'config.json'), '{"a":1}');
    writeFileSync(join(checkpoint, 'sub', 'weights.bin'), 'weights');
    writeFileSync(join(dir, 'blob'), 'tokenizer');
    // Hugging Face snapshots link to blobs: the link counts as the file it points at.
    symlinkSync(join(dir, 'blob'), join(checkpoint, 'tokenizer.json'));
    const expected = modelFilesDigest([
      { path: './config.json', sha256: sha('{"a":1}') },
      { path: './sub/weights.bin', sha256: sha('weights') },
      { path: './tokenizer.json', sha256: sha('tokenizer') },
    ]);
    const cache = join(dir, 'digests.json');
    const lines: string[] = [];
    expect(await checkpointFilesDigest(checkpoint, cache, (line) => lines.push(line))).toBe(expected);
    expect(lines).toHaveLength(3);
    expect(statSync(cache).mode & 0o777).toBe(0o600);
    // Unchanged files come from the cache.
    lines.length = 0;
    expect(await checkpointFilesDigest(checkpoint, cache, (line) => lines.push(line))).toBe(expected);
    expect(lines).toEqual([]);
    // A changed file is read again.
    writeFileSync(join(checkpoint, 'config.json'), '{"a":2}');
    const changed = await checkpointFilesDigest(checkpoint, cache, (line) => lines.push(line));
    expect(lines).toEqual(['hashing ./config.json (0.0 GiB)']);
    expect(changed).not.toBe(expected);
    await expect(checkpointFilesDigest(join(dir, 'snapshot', 'sub', 'empty-dir-missing'))).rejects.toThrow();
  });

  it('keeps its P-256 key in an owner-only PEM file across runs', () => {
    const path = join(dir, 'key.attest.pem');
    const first = loadOrCreateAttestationKey(path);
    expect(first.publicKey).toMatch(/^04[0-9a-f]{128}$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadOrCreateAttestationKey(path).publicKey).toBe(first.publicKey);
    writeFileSync(path, readFileSync(path, 'utf-8').replace(/[A-Za-z0-9]{8}/, 'AAAAAAAA'));
    expect(() => loadOrCreateAttestationKey(path)).toThrow();
  });

  it('attests the engine\'s known witness with the checkpoint, signed so the pool verifies it, never as hardened', async () => {
    const components = { engine: '01'.repeat(32), binary: 'ee'.repeat(32), text: '03'.repeat(32) };
    const path = 'example_model/cuda/tp2/exl3/text';
    let snapshot: Record<string, unknown> | null = { schema: 1, state: 'known', path, components, witness: 'ab'.repeat(32) };
    const { url, keys } = await engine(() => snapshot);
    const key = loadOrCreateAttestationKey(join(dir, 'key.attest.pem'));
    const logs: string[] = [];
    const attester = engineWitnessAttester({ baseUrl: url, apiKey: 'engine-secret', models: { ds: { model: 'org/ds@1', sha256: 'cd'.repeat(32) } }, key, log: (line) => logs.push(line) });
    const cert = { worker: WORKER, key: ENCRYPTION_KEY, expires: 0, certificate: '', pool: WORKER, attestationKey: key.publicKey };
    const attestation = await attester.attest('nonce-1', WORKER, ENCRYPTION_KEY);
    expect(attestation.models).toEqual({ ds: { model: 'org/ds@1', sha256: 'cd'.repeat(32), engine: components.binary, witness: { path, ...components } } });
    expect(attestation.os).toMatch(/\S+ \S+/);
    expect(verifyWorkerAttestation(attestation, cert, { nonce: 'nonce-1', maxAgeS: 60 })).toEqual({ valid: true, hardened: false });
    // The witness read carries the engine's key; no log line does.
    expect(keys).toEqual(['Bearer engine-secret']);
    expect(logs).toEqual([`attesting engine witness ${path}, engine ${components.engine}, binary ${components.binary}`]);
    expect(logs.join('\n')).not.toContain('engine-secret');
    // The same witness again logs nothing new.
    await attester.attest('nonce-2', WORKER, ENCRYPTION_KEY);
    expect(logs).toHaveLength(1);
    // A witness that isn't known is never reported as one: no model is attested while it lasts.
    snapshot = { schema: 1, state: 'unknown', reason: 'unsupported_path' };
    const unknown = await attester.attest('nonce-3', WORKER, ENCRYPTION_KEY);
    expect(unknown.models).toBeUndefined();
    expect(verifyWorkerAttestation(unknown, cert, { nonce: 'nonce-3', maxAgeS: 60 }).valid).toBe(true);
    expect(logs.at(-1)).toBe('attesting no engine witness: the engine\'s witness is not known (unsupported_path)');
    snapshot = { schema: 1, state: 'pending' };
    expect((await attester.attest('nonce-4', WORKER, ENCRYPTION_KEY)).models).toBeUndefined();
    snapshot = null;
    expect(await readEngineWitness(url, undefined)).toEqual({ witness: null, reason: 'the engine serves no witness (start it with --execution-witness)' });
  });

  it('takes only a known, well-formed witness from a snapshot', () => {
    const components = { engine: '01'.repeat(32), binary: '02'.repeat(32), text: '03'.repeat(32) };
    const known = { schema: 1, state: 'known', path: 'a/cuda/tp1/exl3/text', components };
    expect(attestedWitnessFromSnapshot(known)).toEqual({ path: 'a/cuda/tp1/exl3/text', ...components });
    for (const bad of [
      { ...known, state: 'unknown' },
      { ...known, state: 'pending' },
      { ...known, schema: 2 },
      { ...known, path: 'a,b' },
      { ...known, path: 'a#b' },
      { ...known, path: 'has space' },
      { ...known, components: { ...components, engine: 'XY'.repeat(32) } },
      { ...known, components: undefined },
      null,
      [],
    ]) expect(attestedWitnessFromSnapshot(bad)).toBeNull();
  });

  it('reads the engine key from its first line, bare or as a bearer header line, and never echoes it', () => {
    const file = join(dir, 'api-key');
    writeFileSync(file, 'sk-example-key\n');
    expect(readEngineKey(file)).toBe('sk-example-key');
    writeFileSync(file, 'Authorization: Bearer sk-example-key\r\nignored\n');
    expect(readEngineKey(file)).toBe('sk-example-key');
    writeFileSync(file, 'two words here\n');
    expect(() => readEngineKey(file)).toThrow(/holds no key/);
    try {
      readEngineKey(file);
    } catch (err) {
      expect((err as Error).message).not.toContain('two words');
    }
    writeFileSync(file, '\n');
    expect(() => readEngineKey(file)).toThrow(/holds no key/);
  });

  it('parses --model-dirs as service=path, each service once', () => {
    expect(parseModelDirs('a=/m/a, b=/m/b')).toEqual({ a: '/m/a', b: '/m/b' });
    expect(parseModelDirs(undefined)).toEqual({});
    expect(() => parseModelDirs('a')).toThrow(/is not service=/);
    expect(() => parseModelDirs('a=/x,a=/y')).toThrow(/listed twice/);
  });
});
