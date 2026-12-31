import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { createInterface } from 'node:readline';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Socket } from 'node:net';
import { WORKER_CHAT_ROUTE } from '@antseed/node/worker-e2e';
import type { LocalChat } from '../worker.js';
import { probeCapabilities, type EngineCapabilities } from './capabilities.js';
import { requestOverUnixSocket, waitForOwnerOnlySocket } from './unix-socket.js';

/** How long a stopping engine gets after SIGTERM before SIGKILL. */
const STOP_GRACE_MS = 5_000;

/**
 * All the engine inherits from the worker's environment: where checkpoints
 * live and which GPUs it may use. TensorFold reads settings that write request
 * contents to disk or load other code, as the loader does, so nothing else is
 * passed on.
 */
const ENGINE_ENV = [
  'HOME', 'PATH', 'TMPDIR',
  'HF_HOME', 'HF_HUB_CACHE', 'HF_HUB_OFFLINE', 'HF_ENDPOINT',
  'CUDA_VISIBLE_DEVICES', 'CUDA_DEVICE_ORDER', 'HIP_VISIBLE_DEVICES', 'ROCR_VISIBLE_DEVICES', 'HSA_OVERRIDE_GFX_VERSION', 'ZE_AFFINITY_MASK',
];

function engineEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(ENGINE_ENV.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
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

/**
 * Kills `pid` once this process is gone, however it went: a SIGKILL, an OOM
 * kill or a crash runs no handler here, but each closes the pipe the shell
 * reads. It gets a process group of its own, so a signal to the worker's group
 * does not take it first. Kill it once `pid` has exited, before the ID is reused.
 */
function killWithThisProcess(pid: number): ChildProcess {
  const guard = spawn('/bin/sh', ['-c', 'read -r _; kill -9 "$1"', 'sh', String(pid)], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  guard.unref();
  (guard.stdin as Socket | null)?.unref();
  return guard;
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
  /** Path to the tensorfold-native binary, as a file path: it is never looked up on `PATH`. */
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
   * been torn down (its socket and staged binary removed): a
   * caller that wants to keep running must restart a new engine itself; it
   * never fires for a deliberate `stop()`.
   */
  onUnexpectedExit?: (err: Error) => void;
  log?: (line: string) => void;
}

/**
 * Runs a SHA-256-verified TensorFold binary as the colony-pool worker's local
 * engine, reached only over its owner-only Unix socket (`chat`): it opens no
 * TCP port, and neither does this process for it.
 *
 * Its output is logged only until it first reports ready, which is before the
 * worker takes any request: later lines may quote a buyer's prompt.
 */
export class TensorFoldEngine {
  private stopping: Promise<void> | null = null;

  private constructor(
    private readonly child: ChildProcess,
    readonly socketPath: string,
    private readonly runtimeDir: string,
    private readonly output: { muted: boolean },
  ) {}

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
    const runtimeDir = mkdtempSync(pathJoin(tmpdir(), 'colony-tf-'));
    const socketPath = pathJoin(runtimeDir, 'engine.sock');
    let child: ChildProcess | undefined;
    const output = { muted: false };
    try {
      const stagedPath = await stageVerifiedBinary(opts.binaryPath, opts.expectedSha256, runtimeDir, opts.signal);
      opts.signal?.throwIfAborted();
      child = spawn(stagedPath, ['serve', opts.model, '--unix-socket', socketPath, ...(opts.extraArgs ?? [])], { env: engineEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
      const died = new AbortController();
      // A worker that dies without stopping the engine must not leave it holding the GPU.
      if (child.pid !== undefined) {
        const guard = killWithThisProcess(child.pid);
        child.once('exit', () => guard.kill('SIGKILL'));
        guard.once('error', (err) => died.abort(new Error(`Could not start the engine's guard: ${err.message}`, { cause: err })));
      }
      for (const stream of [child.stdout, child.stderr]) {
        if (stream) createInterface({ input: stream }).on('line', (line) => { if (!output.muted) log(`[tensorfold] ${line}`); });
      }
      child.once('exit', (code, signal) => died.abort(new Error(`tensorfold-native exited before its socket was ready (code ${code ?? 'null'}, signal ${signal ?? 'null'})`)));
      child.once('error', (err: NodeJS.ErrnoException) => died.abort(err.code !== 'EACCES' ? err : new Error(
        `Could not execute the verified copy in ${runtimeDir} (${err.message}). If the system temp directory is mounted noexec, set TMPDIR to a short directory that allows execution`,
        { cause: err },
      )));
      const startup = opts.signal ? AbortSignal.any([opts.signal, died.signal]) : died.signal;
      await waitForOwnerOnlySocket(socketPath, opts.startupTimeoutMs ?? 30_000, { signal: startup });
      // Nothing awaits between this check and the exit listener below, so no exit or abort is missed.
      startup.throwIfAborted();
      const engine = new TensorFoldEngine(child, socketPath, runtimeDir, output);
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
      if (child) await terminate(child, 'SIGKILL');
      await rm(runtimeDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async capabilities(timeoutMs?: number): Promise<EngineCapabilities> {
    const capabilities = await probeCapabilities(this.socketPath, timeoutMs);
    if (capabilities.ready) this.output.muted = true;
    return capabilities;
  }

  /** A `PoolWorker`'s transport to this engine. Its errors reach the pool in clear, so they name no local path. */
  readonly chat: LocalChat = async ({ body, accept, signal }) => {
    try {
      const res = await requestOverUnixSocket(this.socketPath, {
        method: WORKER_CHAT_ROUTE.method,
        path: WORKER_CHAT_ROUTE.path,
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), accept },
        body,
        signal,
      });
      return { status: res.statusCode ?? 502, contentType: res.headers['content-type'] ?? '', body: res };
    } catch (cause) {
      throw new Error('Could not get an answer from the local engine', { cause });
    }
  };

  /** Stops the engine and removes its files. Every caller gets the same teardown, so none returns before it is done. */
  stop(): Promise<void> {
    this.stopping ??= (async () => {
      await terminate(this.child, 'SIGTERM');
      await rm(this.runtimeDir, { recursive: true, force: true }).catch(() => {});
    })();
    return this.stopping;
  }
}
