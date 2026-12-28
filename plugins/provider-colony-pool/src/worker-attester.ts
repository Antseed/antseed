import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { chmodSync, createReadStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { release, type } from 'node:os';
import { join } from 'node:path';
import {
  modelFilesDigest,
  workerAttestationMessage,
  type AttestedModel,
  type AttestedWitness,
  type WorkerAttestation,
} from '@antseed/node/worker-e2e';
import type { WorkerAttester } from './worker.js';

/**
 * The reference worker's attester for machines without the Mac app's protections (a Linux server,
 * say): it signs, with a P-256 key kept in a file, the checkpoint each service runs and the
 * execution witness its TensorFold engine reports (`serve --execution-witness`).
 * It reports no signed app, SIP or app-bound key, so a pool never labels it hardened: everything in
 * it is the worker's and the engine's word, which the machine's owner (root) can change.
 */

/** How long the engine has to answer a witness read. */
const WITNESS_TIMEOUT_MS = 5_000;
const DIGEST = /^[0-9a-f]{64}$/;
/** A witness path as an attestation carries it: printable ASCII without the message's separators. */
const WITNESS_PATH = /^[!-~]{1,128}$/;

/**
 * The API key in an `--engine-key-file`: the file's first line, as the bare key or as an
 * `Authorization: Bearer <key>` header line. Errors name the file, never its content.
 */
export function readEngineKey(path: string): string {
  const line = readFileSync(path, 'utf-8').split(/\r?\n/, 1)[0]!.trim();
  const key = (/^authorization:\s*bearer\s+(.+)$/i.exec(line)?.[1] ?? line).trim();
  if (!key || /\s/.test(key)) throw new Error(`--engine-key-file ${path} holds no key on its first line`);
  return key;
}

/**
 * The attested witness in a TensorFold execution witness snapshot (`GET /v1/execution/witness`,
 * schema 1), or null when it isn't `known` (`pending`, `unknown`, …) or isn't well formed.
 */
export function attestedWitnessFromSnapshot(snapshot: unknown): AttestedWitness | null {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) return null;
  const s = snapshot as Record<string, unknown>;
  if (s['schema'] !== 1 || s['state'] !== 'known') return null;
  const components = s['components'];
  if (typeof components !== 'object' || components === null || Array.isArray(components)) return null;
  const { engine, binary, text } = components as Record<string, unknown>;
  const path = s['path'];
  if (typeof path !== 'string' || !WITNESS_PATH.test(path) || /[,=#]/.test(path)) return null;
  if (![engine, binary, text].every((digest) => typeof digest === 'string' && DIGEST.test(digest))) return null;
  return { path, engine: engine as string, binary: binary as string, text: text as string };
}

/** The attestation key: a P-256 key in a PEM file, created on first use. */
export function loadOrCreateAttestationKey(path: string): { privateKey: KeyObject; publicKey: string } {
  let privateKey: KeyObject;
  if (existsSync(path)) {
    privateKey = createPrivateKey(readFileSync(path, 'utf-8'));
    if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      throw new Error(`${path} is not a P-256 private key`);
    }
  } else {
    privateKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
    writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  const coordinate = (value: string | undefined): string => Buffer.from(value ?? '', 'base64url').toString('hex').padStart(64, '0');
  return { privateKey, publicKey: `04${coordinate(jwk.x)}${coordinate(jwk.y)}` };
}

/** Every regular file under `dir`, symlinks followed, as `./relative/path` (what `find -L . -type f` lists). */
function checkpointFiles(dir: string, prefix = '.'): { path: string; full: string; size: number; mtimeMs: number }[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    const stat = statSync(full);
    const path = `${prefix}/${name}`;
    if (stat.isDirectory()) return checkpointFiles(full, path);
    return stat.isFile() ? [{ path, full, size: stat.size, mtimeMs: stat.mtimeMs }] : [];
  });
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 8 * 1024 * 1024 })) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * The digest a worker attests for a checkpoint directory (`modelFilesDigest`), the value
 * `cd DIR && find -L . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256`
 * prints. Hashing hundreds of gigabytes takes minutes, so with `cachePath` each file's digest is kept
 * there by path, size and modification time, and only new or changed files are read again.
 */
export async function checkpointFilesDigest(dir: string, cachePath?: string, log?: (line: string) => void): Promise<string> {
  type Cached = Record<string, { size: number; mtimeMs: number; sha256: string }>;
  let cache: Cached = {};
  if (cachePath && existsSync(cachePath)) {
    try {
      cache = JSON.parse(readFileSync(cachePath, 'utf-8')) as Cached;
    } catch {
      cache = {};
    }
  }
  const files = checkpointFiles(dir);
  if (files.length === 0) throw new Error(`${dir} has no files to attest`);
  const next: Cached = {};
  const digests: { path: string; sha256: string }[] = [];
  for (const file of files) {
    const known = cache[file.full];
    let sha256 = known && known.size === file.size && known.mtimeMs === file.mtimeMs ? known.sha256 : null;
    if (!sha256) {
      log?.(`hashing ${file.path} (${(file.size / 2 ** 30).toFixed(1)} GiB)`);
      sha256 = await fileSha256(file.full);
    }
    next[file.full] = { size: file.size, mtimeMs: file.mtimeMs, sha256 };
    digests.push({ path: file.path, sha256 });
  }
  if (cachePath) writeFileSync(cachePath, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  return modelFilesDigest(digests);
}

/** Parse `--model-dirs`: `service=/path,…`, each service at most once. */
export function parseModelDirs(raw: string | undefined): Record<string, string> {
  const dirs: Record<string, string> = {};
  for (const entry of (raw ?? '').split(',').map((part) => part.trim()).filter(Boolean)) {
    const at = entry.indexOf('=');
    const service = at > 0 ? entry.slice(0, at).trim() : '';
    const dir = at > 0 ? entry.slice(at + 1).trim() : '';
    if (!service || !dir) throw new Error(`--model-dirs: "${entry}" is not service=/path/to/checkpoint`);
    if (service in dirs) throw new Error(`--model-dirs: ${service} is listed twice`);
    dirs[service] = dir;
  }
  return dirs;
}

/** Read the engine's execution witness; null when it can't be read or isn't known. */
export async function readEngineWitness(baseUrl: string, apiKey: string | undefined): Promise<{ witness: AttestedWitness | null; reason: string }> {
  const url = new URL('/v1/execution/witness', baseUrl);
  try {
    const response = await fetch(url, {
      redirect: 'error',
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(WITNESS_TIMEOUT_MS),
    });
    if (response.status === 404) return { witness: null, reason: 'the engine serves no witness (start it with --execution-witness)' };
    if (!response.ok) return { witness: null, reason: `the engine answered the witness read with HTTP ${response.status}` };
    const snapshot = (await response.json()) as Record<string, unknown>;
    const witness = attestedWitnessFromSnapshot(snapshot);
    if (witness) return { witness, reason: 'known' };
    const why = typeof snapshot['reason'] === 'string' ? snapshot['reason'] : 'unreadable';
    return { witness: null, reason: `the engine's witness is not known (${why}${typeof snapshot['feature'] === 'string' ? ` ${snapshot['feature']}` : ''})` };
  } catch (err) {
    return { witness: null, reason: `could not read the engine's witness: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export interface EngineWitnessAttesterOptions {
  /** The local TensorFold server, the worker's `--base-url`. */
  baseUrl: string;
  apiKey?: string;
  /** Service → the checkpoint it runs (`repo@revision`) and the digest of its files. */
  models: Record<string, { model: string; sha256: string }>;
  key: { privateKey: KeyObject; publicKey: string };
  log?: (line: string) => void;
}

/**
 * Attests each service's checkpoint with the engine's current witness, read fresh for every
 * attestation (the pool asks again every few minutes, so a restarted or changed engine shows at the
 * next one). While the witness isn't known no model is attested: the attestation names the engine
 * executable only through the witness's `binary`, and a witness is never reported as more than it is.
 */
export function engineWitnessAttester(opts: EngineWitnessAttesterOptions): WorkerAttester {
  let lastState = '';
  return {
    publicKey: opts.key.publicKey,
    async attest(nonce, worker, encryptionKey): Promise<WorkerAttestation> {
      const { witness, reason } = await readEngineWitness(opts.baseUrl, opts.apiKey);
      const state = witness ? `${witness.path}#${witness.engine}#${witness.binary}` : reason;
      if (state !== lastState) {
        lastState = state;
        if (!witness) opts.log?.(`attesting no engine witness: ${reason}`);
        else opts.log?.(`attesting engine witness ${witness.path}, engine ${witness.engine}, binary ${witness.binary}`);
      }
      const models: Record<string, AttestedModel> = witness
        ? Object.fromEntries(Object.entries(opts.models).map(([service, { model, sha256 }]) => [service, { model, sha256, engine: witness.binary, witness }]))
        : {};
      const statement: Omit<WorkerAttestation, 'signature'> = {
        v: 1,
        teamId: null,
        signingId: null,
        cdhash: null,
        sip: false,
        hardenedRuntime: false,
        debuggerDenied: false,
        keyAppBound: false,
        os: `${type()} ${release()}`,
        serial: null,
        udid: null,
        ...(Object.keys(models).length > 0 ? { models } : {}),
        issued: Math.floor(Date.now() / 1000),
        nonce,
      };
      const signature = sign('sha256', Buffer.from(workerAttestationMessage(worker, encryptionKey, statement)), { key: opts.key.privateKey, dsaEncoding: 'der' });
      return { ...statement, signature: signature.toString('base64') };
    },
  };
}
