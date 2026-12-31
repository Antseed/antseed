import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, createReadStream, mkdirSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { delimiter as pathDelimiter, dirname, join as pathJoin, resolve as pathResolve } from 'node:path';
import { createInterface } from 'node:readline';
import { probeCapabilities, type EngineCapabilities } from './capabilities.js';
import { assertOwnerOnlySocket, createUnixSocketHttpBridge, waitForUnixSocket, type UnixSocketHttpBridge } from './unix-socket.js';

/** The header the bridge requires on every request, so only this process (which alone knows the per-start token) can reach the engine through it. */
export const BRIDGE_AUTH_HEADER = 'x-colony-engine-bridge-token';

/**
 * Resolves `command` to one absolute path: the same file `child_process.spawn`
 * would run. A path containing a separator resolves relative to the current
 * working directory, same as `spawn` already does for one; a bare name (no
 * separator) is looked up on `PATH`, the same lookup `spawn` itself performs
 * for one. Hashing `command` as a bare filesystem path (relative to the
 * working directory) while `spawn` searches `PATH` for the very same bare
 * name can verify one file and run a different one found earlier on `PATH`
 * with the same name; resolving once, the same way `spawn` would, and using
 * that exact path for both the hash check and the spawn itself closes that
 * gap.
 */
export function resolveBinaryPath(command: string): string {
  if (command.includes('/') || command.includes('\\')) return pathResolve(command);
  const pathEnv = process.env['PATH'] ?? '';
  const extensions = process.platform === 'win32' ? (process.env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  for (const dir of pathEnv.split(pathDelimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = pathJoin(dir, `${command}${ext}`);
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // Try the next directory.
      }
    }
  }
  throw new Error(`${command} was not found on PATH`);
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

/**
 * Throws unless `binaryPath`'s SHA-256 equals `expectedSha256Hex`
 * (case-insensitive hex): the engine runs decrypted prompts, so this worker
 * never execs one whose bytes it did not pin itself.
 */
export async function verifyBinary(binaryPath: string, expectedSha256Hex: string): Promise<void> {
  const expected = expectedSha256Hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('Expected SHA-256 must be 64 lowercase hex characters');
  const actual = await sha256File(binaryPath);
  if (actual !== expected) throw new Error(`Refusing to run ${binaryPath}: its SHA-256 is ${actual}, not the pinned ${expected}`);
}

export interface TensorFoldEngineOptions {
  /** Path to the tensorfold-native binary. */
  binaryPath: string;
  /** Its expected SHA-256, hex (case-insensitive): refused unless it matches, never run unverified. */
  expectedSha256: string;
  /** The checkpoint to serve, as `tensorfold-native serve` takes it (a Hugging Face repo id or local path). */
  model: string;
  /** Where to bind the engine's owner-only Unix socket. */
  socketPath: string;
  /** Extra `serve` flags, e.g. `--context 8192`, `--name local-model`. */
  extraArgs?: string[];
  /** How long to wait for the socket to appear after spawning (default 30s; loading a checkpoint can take a while, this is only for the socket, not the model). */
  startupTimeoutMs?: number;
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
    const binaryPath = resolveBinaryPath(opts.binaryPath);
    await verifyBinary(binaryPath, opts.expectedSha256);
    // The default socket sits next to the worker's key file, whose directory
    // this call may be the first thing to need: a fresh install must not fail
    // here for a directory that simply does not exist yet.
    mkdirSync(dirname(opts.socketPath), { recursive: true, mode: 0o700 });
    const args = ['serve', opts.model, '--unix-socket', opts.socketPath, ...(opts.extraArgs ?? [])];
    const child = spawn(binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) {
      if (stream) createInterface({ input: stream }).on('line', (line) => log(`[tensorfold] ${line}`));
    }
    const exited = new Promise<never>((_resolve, reject) => {
      child.once('exit', (code, signal) => reject(new Error(`tensorfold-native exited before its socket was ready (code ${code ?? 'null'}, signal ${signal ?? 'null'})`)));
      child.once('error', reject);
    });
    try {
      await Promise.race([waitForUnixSocket(opts.socketPath, opts.startupTimeoutMs ?? 30_000), exited]);
    } catch (err) {
      child.kill('SIGKILL');
      throw err;
    }
    assertOwnerOnlySocket(opts.socketPath);
    const bridgeToken = randomBytes(32).toString('hex');
    const bridge = await createUnixSocketHttpBridge(opts.socketPath, { requiredHeader: { name: BRIDGE_AUTH_HEADER, value: bridgeToken } });
    return new TensorFoldEngine(child, bridge, opts.socketPath, bridgeToken);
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
  }
}
