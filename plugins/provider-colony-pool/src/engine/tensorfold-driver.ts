import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { createInterface } from 'node:readline';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolveExecutablePath } from '@antseed/provider-core';
import { probeCapabilities, type EngineCapabilities } from './capabilities.js';
import { createUnixSocketHttpBridge, waitForOwnerOnlySocket, type UnixSocketHttpBridge } from './unix-socket.js';

/** The header the bridge requires on every request, so only this process (which alone knows the per-start token) can reach the engine through it. */
export const BRIDGE_AUTH_HEADER = 'x-colony-engine-bridge-token';

/** How long a stopping engine gets after SIGTERM before SIGKILL. */
const STOP_GRACE_MS = 5_000;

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

function normalizeSha256Hex(expectedSha256Hex: string): string {
  const expected = expectedSha256Hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('Expected SHA-256 must be 64 lowercase hex characters');
  return expected;
}

/**
 * Copies `sourcePath` into `dir`, hashing the exact bytes written, so what is
 * later run is what was verified: hashing the original and then spawning it by
 * path again would let it be replaced in between. Throws if the digest does not
 * match; the caller removes `dir`.
 */
async function stageVerifiedBinary(sourcePath: string, expectedSha256Hex: string, dir: string, signal?: AbortSignal): Promise<string> {
  const expected = normalizeSha256Hex(expectedSha256Hex);
  const stagedPath = pathJoin(dir, 'tensorfold-native');
  const hash = createHash('sha256');
  const hashingPassThrough = new Transform({
    transform(chunk: Buffer, _enc, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(createReadStream(sourcePath), hashingPassThrough, createWriteStream(stagedPath, { flags: 'wx', mode: 0o700 }), { signal });
  const actual = hash.digest('hex');
  if (actual !== expected) throw new Error(`Refusing to run ${sourcePath}: its staged copy's SHA-256 is ${actual}, not the pinned ${expected}`);
  return stagedPath;
}

/** Ends `child` with `signal`, then SIGKILL if it is still there after the grace period, and waits for it to be gone. */
async function terminate(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill(signal);
  const escalate = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS);
  await exited;
  clearTimeout(escalate);
}

export interface TensorFoldEngineOptions {
  /** Path to the tensorfold-native binary. */
  binaryPath: string;
  /** Its expected SHA-256, hex (case-insensitive): refused unless it matches, never run unverified. */
  expectedSha256: string;
  /** The checkpoint to serve, as `tensorfold-native serve` takes it (a Hugging Face repo id or local path). */
  model: string;
  /** Extra `serve` flags, e.g. `--context 8192`, `--name local-model`. */
  extraArgs?: string[];
  /** How long to wait for the socket to appear after spawning (default 30s; loading a checkpoint can take a while, this is only for the socket, not the model). */
  startupTimeoutMs?: number;
  /** Aborts a start still under way: `start()` then kills the engine, removes its files and rejects. */
  signal?: AbortSignal;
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
  private stopping: Promise<void> | null = null;

  private constructor(
    private readonly child: ChildProcess,
    private readonly bridge: UnixSocketHttpBridge,
    readonly socketPath: string,
    private readonly bridgeToken: string,
    private readonly runtimeDir: string,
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

  /**
   * Everything a start creates lives in one fresh `mkdtemp` directory (owner-only,
   * unpredictable name) under the system temp root: the verified binary copy and the
   * engine's socket. No caller names either path, so no other user can put their own
   * file or socket there. Until it returns, `start()` owns that directory and the child,
   * and removes both on any failure or abort.
   */
  static async start(opts: TensorFoldEngineOptions): Promise<TensorFoldEngine> {
    const log = opts.log ?? ((): void => {});
    opts.signal?.throwIfAborted();
    const sourcePath = resolveBinaryPath(opts.binaryPath);
    const runtimeDir = mkdtempSync(pathJoin(tmpdir(), 'colony-tf-'));
    const socketPath = pathJoin(runtimeDir, 'engine.sock');
    let child: ChildProcess | undefined;
    let bridge: UnixSocketHttpBridge | undefined;
    try {
      const stagedPath = await stageVerifiedBinary(sourcePath, opts.expectedSha256, runtimeDir, opts.signal);
      opts.signal?.throwIfAborted();
      child = spawn(stagedPath, ['serve', opts.model, '--unix-socket', socketPath, ...(opts.extraArgs ?? [])], { stdio: ['ignore', 'pipe', 'pipe'] });
      for (const stream of [child.stdout, child.stderr]) {
        if (stream) createInterface({ input: stream }).on('line', (line) => log(`[tensorfold] ${line}`));
      }
      const died = new AbortController();
      child.once('exit', (code, signal) => died.abort(new Error(`tensorfold-native exited before its socket was ready (code ${code ?? 'null'}, signal ${signal ?? 'null'})`)));
      child.once('error', (err) => died.abort(err));
      const startup = opts.signal ? AbortSignal.any([opts.signal, died.signal]) : died.signal;
      await waitForOwnerOnlySocket(socketPath, opts.startupTimeoutMs ?? 30_000, { signal: startup });
      const bridgeToken = randomBytes(32).toString('hex');
      bridge = await createUnixSocketHttpBridge(socketPath, { requiredHeader: { name: BRIDGE_AUTH_HEADER, value: bridgeToken } });
      // Nothing awaits between this check and the exit listener below, so no exit or abort is missed.
      startup.throwIfAborted();
      const engine = new TensorFoldEngine(child, bridge, socketPath, bridgeToken, runtimeDir);
      // From here, an exit the engine did not ask for itself (a crash, an OOM kill) is reported so a
      // caller can withdraw whatever it was advertising; `stopping` is already set by the time a
      // deliberate `stop()` lets the child exit, so that path never reaches the callback.
      child.once('exit', (code, signal) => {
        if (engine.stopping) return;
        const err = new Error(`tensorfold-native exited unexpectedly (code ${code ?? 'null'}, signal ${signal ?? 'null'})`);
        void engine.stop().finally(() => opts.onUnexpectedExit?.(err));
      });
      return engine;
    } catch (err) {
      await bridge?.close();
      if (child) await terminate(child, 'SIGKILL');
      await rm(runtimeDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  capabilities(timeoutMs?: number): Promise<EngineCapabilities> {
    return probeCapabilities(this.socketPath, timeoutMs);
  }

  /** Stops the engine and removes its files. Every caller gets the same teardown, so none returns before it is done. */
  stop(): Promise<void> {
    this.stopping ??= (async () => {
      await this.bridge.close();
      await terminate(this.child, 'SIGTERM');
      await rm(this.runtimeDir, { recursive: true, force: true }).catch(() => {});
    })();
    return this.stopping;
  }
}
