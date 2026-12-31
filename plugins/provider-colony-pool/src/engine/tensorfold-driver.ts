import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, statSync } from 'node:fs';
import { rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join as pathJoin } from 'node:path';
import { createInterface } from 'node:readline';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolveExecutablePath } from '@antseed/provider-core';
import { probeCapabilities, type EngineCapabilities } from './capabilities.js';
import { createUnixSocketHttpBridge, waitForOwnerOnlySocket, type UnixSocketHttpBridge } from './unix-socket.js';

/** The header the bridge requires on every request, so only this process (which alone knows the per-start token) can reach the engine through it. */
export const BRIDGE_AUTH_HEADER = 'x-colony-engine-bridge-token';

/** Owner-only: readable, writable and (for a directory) listable by its owner alone, no group or other access. */
const OWNER_ONLY_DIR_MODE = 0o700;

/**
 * Resolves `command` to one absolute path: the same file `child_process.spawn`
 * would run. Hashing `command` as a bare filesystem path (relative to the
 * working directory) while `spawn` searches `PATH` for the very same bare
 * name can verify one file and run a different one found earlier on `PATH`
 * with the same name; resolving once, the same way `spawn` would, and using
 * that exact path as the one source `start()` reads to stage and hash,
 * closes that gap. Throws when a bare name is not found on `PATH`.
 */
export function resolveBinaryPath(command: string): string {
  const resolved = resolveExecutablePath(command);
  if (resolved === null) throw new Error(`${command} was not found on PATH`);
  return resolved;
}

/** The SHA-256 of a file's bytes, lowercase hex. */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk: string | Buffer) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function normalizeSha256Hex(expectedSha256Hex: string): string {
  const expected = expectedSha256Hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('Expected SHA-256 must be 64 lowercase hex characters');
  return expected;
}

/**
 * Throws unless `binaryPath`'s SHA-256 equals `expectedSha256Hex`
 * (case-insensitive hex): the engine runs decrypted prompts, so this worker
 * never execs one whose bytes it did not pin itself. A narrower unit check
 * than what `start()` itself does: exported for its own direct tests below,
 * it reads `binaryPath` straight (the original, not a staged copy), so it
 * does not exercise the staging-and-spawn path `start()` actually runs on;
 * that path has its own tests (the TOCTOU and staged-directory tests).
 */
export async function verifyBinary(binaryPath: string, expectedSha256Hex: string): Promise<void> {
  const expected = normalizeSha256Hex(expectedSha256Hex);
  const actual = await sha256File(binaryPath);
  if (actual !== expected) throw new Error(`Refusing to run ${binaryPath}: its SHA-256 is ${actual}, not the pinned ${expected}`);
}

/**
 * A fresh, owner-only directory under the system's trusted temp root
 * (`os.tmpdir()`), for the verified binary copy alone, never a directory a
 * caller supplied for anything else (its socket, its key file): an existing
 * directory a caller named for another purpose may be one this worker does
 * not own and cannot make private (`mkdirSync`'s `mode` has no effect on a
 * directory that already exists), so the file's own `0700` permission alone
 * would be protecting its *contents*, not the directory entry pointing at it,
 * which another user able to write that directory could still replace.
 * `mkdtempSync` instead creates a brand new directory, with an unpredictable
 * name and (per POSIX `mkdtemp`) owner-only permissions from the moment it
 * exists; the mode is still asserted explicitly below, rather than trusted
 * blindly, in case a platform's `mkdtemp` ever defaults to something wider.
 */
function createPrivateStagingDir(): string {
  const dir = mkdtempSync(pathJoin(tmpdir(), 'colony-pool-tensorfold-'));
  const mode = statSync(dir).mode & 0o777;
  if (mode !== OWNER_ONLY_DIR_MODE) throw new Error(`Refusing to stage into ${dir}: its permissions are ${mode.toString(8)}, not owner-only (0700)`);
  return dir;
}

/**
 * Copies `sourcePath` into a fresh, randomly-named file under `stageDir`
 * (owner-only, `0700`), hashing the exact bytes that pass through that one
 * copy as they are written, then execs the staged copy, never the original
 * path again. Verifying `sourcePath` and then separately reopening it by path
 * to `spawn` it leaves a window, however small, in which the two reads can
 * land on different bytes (the path replaced between them); reading the
 * source exactly once and writing what was read is what is later run, so the
 * hashed bytes and the executed bytes are provably the same file, not two
 * reads of the same name. Deletes the staged copy and throws if the digest
 * does not match.
 */
async function stageVerifiedBinary(sourcePath: string, expectedSha256Hex: string, stageDir: string): Promise<string> {
  const expected = normalizeSha256Hex(expectedSha256Hex);
  const stagedPath = pathJoin(stageDir, `tensorfold-${randomBytes(6).toString('hex')}`);
  const hash = createHash('sha256');
  const hashingPassThrough = new Transform({
    transform(chunk: Buffer, _enc, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(createReadStream(sourcePath), hashingPassThrough, createWriteStream(stagedPath, { flags: 'wx', mode: 0o700 }));
  } catch (err) {
    await unlink(stagedPath).catch(() => {});
    throw err;
  }
  const actual = hash.digest('hex');
  if (actual !== expected) {
    await unlink(stagedPath).catch(() => {});
    throw new Error(`Refusing to run ${sourcePath}: its staged copy's SHA-256 is ${actual}, not the pinned ${expected}`);
  }
  return stagedPath;
}

export interface TensorFoldEngineOptions {
  /** Path to the tensorfold-native binary. */
  binaryPath: string;
  /** Its expected SHA-256, hex (case-insensitive): refused unless it matches, never run unverified. */
  expectedSha256: string;
  /** The checkpoint to serve, as `tensorfold-native serve` takes it (a Hugging Face repo id or local path). */
  model: string;
  /**
   * Pins the engine's Unix socket to this exact path. Refuses to start if
   * anything already exists there, rather than silently treating a leftover
   * from a previous, uncleanly-stopped run as this launch's own socket.
   * Omit to generate a fresh, randomly-named path inside `socketDir` for
   * this instance alone, so a stale leftover can never collide with it.
   */
  socketPath?: string;
  /**
   * Directory the generated socket lives in (never the staged, verified
   * binary copy, which always stages into its own private directory under
   * the system temp root, regardless of this option); created with mode
   * `0700`. Defaults to `socketPath`'s own directory when `socketPath` is
   * given; required when it is not.
   */
  socketDir?: string;
  /** Extra `serve` flags, e.g. `--context 8192`, `--name local-model`. */
  extraArgs?: string[];
  /** How long to wait for the socket to appear after spawning (default 30s; loading a checkpoint can take a while, this is only for the socket, not the model). */
  startupTimeoutMs?: number;
  /**
   * Called once, if the engine's process exits on its own after a
   * successful start (a crash, an OOM kill, anything other than this
   * process's own `stop()`). By the time this fires, the engine has already
   * been torn down (bridge closed, socket and staged binary removed): a
   * caller that wants to keep running must restart a new engine itself; it
   * never fires for a deliberate `stop()`.
   */
  onUnexpectedExit?: (err: Error) => void;
  log?: (line: string) => void;
}

/**
 * Runs a SHA-256-verified TensorFold binary as the colony-pool worker's local
 * engine: reached only over its owner-only Unix socket, never a TCP port.
 * `baseUrl` bridges that socket to a loopback HTTP origin, so `PoolWorker`'s
 * existing `baseUrl` option (built for an HTTP(S) local model server) needs
 * no change to serve requests from it; the engine itself still never opens a
 * TCP port, only this process's own loopback bridge does.
 */
export class TensorFoldEngine {
  private stopped = false;

  private constructor(
    private readonly child: ChildProcess,
    private readonly bridge: UnixSocketHttpBridge,
    readonly socketPath: string,
    private readonly bridgeToken: string,
    private readonly stagingDir: string,
  ) {}

  /** The loopback origin a `PoolWorker` can use as its `baseUrl`. */
  get baseUrl(): string {
    return this.bridge.url;
  }

  /**
   * The header a caller must send on every request to `baseUrl` for the
   * bridge to forward it: a per-start random token known only to this
   * process, so another local user who reaches the loopback bridge (binding
   * to `127.0.0.1` restricts the port, not the OS user that may connect to
   * it) still cannot reach the engine through it.
   */
  get bridgeHeaders(): Record<string, string> {
    return { [BRIDGE_AUTH_HEADER]: this.bridgeToken };
  }

  static async start(opts: TensorFoldEngineOptions): Promise<TensorFoldEngine> {
    const log = opts.log ?? ((): void => {});
    if (opts.socketPath === undefined && opts.socketDir === undefined) {
      throw new Error('TensorFoldEngine.start needs socketPath, socketDir, or both');
    }
    // The default (generated) socket sits next to the worker's key file, whose directory this
    // call may be the first thing to need: a fresh install must not fail here for a directory
    // that simply does not exist yet. The staged, verified binary copy never shares that
    // directory (see createPrivateStagingDir): a caller-named directory, existing or not, is not
    // one this process can guarantee is private, since mkdirSync's mode has no effect on a
    // directory that already exists.
    const socketDir = opts.socketDir ?? dirname(opts.socketPath!);
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    const sourcePath = resolveBinaryPath(opts.binaryPath);
    const stagingDir = createPrivateStagingDir();
    let socketPath: string;
    let stagedBinaryPath: string;
    try {
      stagedBinaryPath = await stageVerifiedBinary(sourcePath, opts.expectedSha256, stagingDir);
      if (opts.socketPath !== undefined) {
        if (existsSync(opts.socketPath)) {
          throw new Error(`Refusing to start: ${opts.socketPath} already exists; remove it, or omit --tensorfold-socket to use a generated path`);
        }
        socketPath = opts.socketPath;
      } else {
        // A fresh name every start: a leftover socket from a previous, uncleanly-stopped run uses a
        // different name and can never be mistaken for this launch's own.
        socketPath = pathJoin(socketDir, `engine-${randomBytes(6).toString('hex')}.sock`);
      }
    } catch (err) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    const args = ['serve', opts.model, '--unix-socket', socketPath, ...(opts.extraArgs ?? [])];
    const child = spawn(stagedBinaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) {
      if (stream) createInterface({ input: stream }).on('line', (line) => log(`[tensorfold] ${line}`));
    }
    const exited = new Promise<never>((_resolve, reject) => {
      child.once('exit', (code, signal) => reject(new Error(`tensorfold-native exited before its socket was ready (code ${code ?? 'null'}, signal ${signal ?? 'null'})`)));
      child.once('error', reject);
    });
    const cleanupFailedStart = async (): Promise<void> => {
      child.kill('SIGKILL');
      await unlink(socketPath).catch(() => {});
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    };
    // One cleanup path, not two: waiting for the socket and creating the bridge over it are two
    // steps of the same startup, and a failure at either leaves the same things behind to remove.
    let bridge: UnixSocketHttpBridge;
    try {
      await Promise.race([waitForOwnerOnlySocket(socketPath, opts.startupTimeoutMs ?? 30_000), exited]);
      const bridgeToken = randomBytes(32).toString('hex');
      bridge = await createUnixSocketHttpBridge(socketPath, { requiredHeader: { name: BRIDGE_AUTH_HEADER, value: bridgeToken } });
      const engine = new TensorFoldEngine(child, bridge, socketPath, bridgeToken, stagingDir);
      // From here, an exit the engine did not ask for itself (a crash, an OOM kill) is reported so a
      // caller can withdraw whatever it was advertising; `stopped` is already true by the time a
      // deliberate `stop()` lets the child actually exit, so that path never reaches this branch.
      child.on('exit', (code, signal) => {
        if (engine.stopped) return;
        const err = new Error(`tensorfold-native exited unexpectedly (code ${code ?? 'null'}, signal ${signal ?? 'null'})`);
        void engine.stop().finally(() => opts.onUnexpectedExit?.(err));
      });
      return engine;
    } catch (err) {
      await cleanupFailedStart();
      throw err;
    }
  }

  capabilities(timeoutMs?: number): Promise<EngineCapabilities> {
    return probeCapabilities(this.socketPath, timeoutMs);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.bridge.close();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.child.kill('SIGKILL');
          resolve();
        }, 5_000);
        this.child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await unlink(this.socketPath).catch(() => {});
    await rm(this.stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}
