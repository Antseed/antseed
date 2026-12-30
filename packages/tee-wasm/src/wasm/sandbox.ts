/**
 * Runs an instrumented guest for one request (SPEC section 5.5).
 *
 * `worker` (default) isolates the guest in its own V8 heap and can kill it at
 * any time. `in-process` runs the same guest-side code on the calling thread:
 * a pure guest loop there is stopped by fuel only, and the timers take effect
 * at the next host call.
 *
 * Every run gets a new worker and a new instance, so no linear memory or global
 * survives a request.
 */
import { randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { ExecutionMode, OutputDisposition } from '../types.js';
import {
  allowedImportsForMode,
  createHostAbiDispatcher,
  type HostAbiCallbacks,
  type HostAbiDispatcher,
  type SinkState,
} from './abi.js';
import { validateAndInstrumentWasm, type InstrumentedWasmModule } from './fuel.js';
import {
  WasmSandboxError,
  runGuest,
  type GuestRunInput,
  type GuestRunReport,
  type ParentToWorker,
  type WorkerToParent,
} from './sandbox-worker.js';
import type { WasmValidationPolicy } from './validator.js';

export type SandboxBackend = 'worker' | 'in-process';

export interface WasmSandboxOptions {
  sandboxBackend?: SandboxBackend;
  /** Budget for guest execution only; paused while the parent serves a host call. */
  guestCpuTimeoutMs?: number;
  /** Budget for the whole run, upstream time included. */
  wallTimeoutMs?: number;
  /** Policy fan-out limit; capped by the mode's own limit. */
  maxUpstreamCalls?: number;
}

export interface SandboxRequest {
  /** JSON shown to the guest through `req_meta`. */
  reqMeta: Uint8Array | string;
  reqBody?: Uint8Array | string;
  /** Keyed by the decimal `asset_id` passed to `asset_read`. */
  readonlyAssets?: Readonly<Record<string, Uint8Array | string>>;
  /** Seed for `det_random`; random when omitted. */
  detRandomSeed?: Uint8Array;
  callbacks: HostAbiCallbacks;
}

export interface SandboxResult {
  /** The guest's return value: `0`, or a negative errno. */
  returnCode: number;
  fuelConsumed: bigint;
  /** `OPEN` means the guest returned without responding. */
  sinkState: SinkState;
  outputDisposition?: OutputDisposition;
  /** Upstream call whose response was delivered, if any. */
  respondedCallIndex?: number;
  /** Attempts, including failed ones. */
  upstreamCalls: number;
}

const DEFAULT_GUEST_CPU_TIMEOUT_MS = 5_000;
const DEFAULT_WALL_TIMEOUT_MS = 120_000;
/** The worker is loaded as a file, so its name follows how this module runs: `src` as TypeScript, `dist` compiled. */
const WORKER_URL = import.meta.url.endsWith('.ts')
  ? new URL('./sandbox-worker.ts', import.meta.url)
  : new URL('./sandbox-worker.js', import.meta.url);

/**
 * Copy with an exactly sized backing buffer. Structured clone sends the whole
 * ArrayBuffer behind a view, and small Buffers share one pool, so posting them
 * directly could carry unrelated secrets into the worker.
 */
function isolated(data: Uint8Array | string): Uint8Array {
  return Uint8Array.from(typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
}

/** The complete set of data a guest worker receives. */
export function buildGuestRunInput(module: InstrumentedWasmModule, request: SandboxRequest): GuestRunInput {
  return {
    instrumentedBytes: isolated(module.instrumentedBytes),
    allowedImports: [...allowedImportsForMode(module.validated.executionMode)],
    maxFuel: module.maxFuel,
    reqMetaBytes: isolated(request.reqMeta),
    reqBodyBytes: isolated(request.reqBody ?? ''),
    readonlyAssets: Object.fromEntries(
      Object.entries(request.readonlyAssets ?? {}).map(([id, data]) => [id, isolated(data)]),
    ),
    detRandomSeed: isolated(request.detRandomSeed ?? randomBytes(32)),
  };
}

/** Counts down only between `resume` and `pause`. */
class PausableTimer {
  private remainingMs: number;
  private runningSince: number | undefined;
  private handle: NodeJS.Timeout | undefined;

  constructor(budgetMs: number, private readonly onExpire: () => void) {
    this.remainingMs = budgetMs;
  }

  resume(): void {
    if (this.runningSince !== undefined) return;
    this.runningSince = performance.now();
    this.handle = setTimeout(this.onExpire, Math.max(0, this.remainingMs));
  }

  pause(): void {
    if (this.runningSince === undefined) return;
    clearTimeout(this.handle);
    this.remainingMs -= performance.now() - this.runningSince;
    this.runningSince = undefined;
  }

  get expired(): boolean {
    const running = this.runningSince === undefined ? 0 : performance.now() - this.runningSince;
    return this.remainingMs - running <= 0;
  }
}

const wallTimeout = (what: string, ms: number): WasmSandboxError =>
  new WasmSandboxError('WALL_TIMEOUT', `${what} exceeded ${ms} ms`);

export class WasmSandbox {
  readonly module: InstrumentedWasmModule;
  readonly backend: SandboxBackend;
  private readonly guestCpuTimeoutMs: number;
  private readonly wallTimeoutMs: number;
  private readonly maxUpstreamCalls: number | undefined;

  constructor(module: InstrumentedWasmModule, options: WasmSandboxOptions = {}) {
    this.module = module;
    this.backend = options.sandboxBackend ?? 'worker';
    this.guestCpuTimeoutMs = options.guestCpuTimeoutMs ?? DEFAULT_GUEST_CPU_TIMEOUT_MS;
    this.wallTimeoutMs = options.wallTimeoutMs ?? DEFAULT_WALL_TIMEOUT_MS;
    this.maxUpstreamCalls = options.maxUpstreamCalls;
  }

  /** Validates and instruments `rawBytes`; throws `WasmValidationError` if refused. */
  static fromRawWasm(
    rawBytes: Uint8Array,
    policy: WasmValidationPolicy,
    maxFuel: bigint,
    options: WasmSandboxOptions = {},
  ): WasmSandbox {
    return new WasmSandbox(validateAndInstrumentWasm(rawBytes, policy, maxFuel), options);
  }

  get executionMode(): ExecutionMode {
    return this.module.validated.executionMode;
  }

  /**
   * Resolves when the guest returns. Rejects with `WasmSandboxError` on a trap
   * or timeout, and with the original error if a host callback threw. After a
   * rejection, discard whatever the callbacks had already accepted.
   */
  async run(request: SandboxRequest): Promise<SandboxResult> {
    const dispatcher = createHostAbiDispatcher({
      executionMode: this.executionMode,
      callbacks: request.callbacks,
      ...(this.maxUpstreamCalls === undefined ? {} : { maxUpstreamCalls: this.maxUpstreamCalls }),
    });
    const input = buildGuestRunInput(this.module, request);
    let report: GuestRunReport;
    try {
      report = this.backend === 'worker'
        ? await this.runInWorker(input, dispatcher)
        : await this.runInProcess(input, dispatcher);
    } catch (error) {
      dispatcher.close(error instanceof WasmSandboxError ? error : new WasmSandboxError('GUEST_TRAP_UNREACHABLE'));
      throw error;
    }
    return this.conclude(report, dispatcher);
  }

  private conclude(report: GuestRunReport, dispatcher: HostAbiDispatcher): SandboxResult {
    const { state } = dispatcher;
    const remaining = report.fuelRemaining > 0n ? report.fuelRemaining : 0n;
    const fuelConsumed = this.module.maxFuel - remaining;
    // The dispatcher's own record beats whatever the guest side reports.
    const { failure } = state;
    if (failure !== undefined || !report.ok) {
      let error = failure;
      if (failure instanceof WasmSandboxError) {
        error = new WasmSandboxError(failure.code, failure.detail, fuelConsumed);
      } else if (failure === undefined && !report.ok) {
        error = new WasmSandboxError(report.code, report.detail, fuelConsumed);
      }
      dispatcher.close(error instanceof WasmSandboxError ? error : new WasmSandboxError('GUEST_TRAP_UNREACHABLE'));
      throw error;
    }
    dispatcher.close();
    return {
      returnCode: report.returnCode,
      fuelConsumed,
      sinkState: state.sinkState,
      ...(state.outputDisposition === undefined ? {} : { outputDisposition: state.outputDisposition }),
      ...(state.respondedCallIndex === undefined ? {} : { respondedCallIndex: state.respondedCallIndex }),
      upstreamCalls: state.upstreamCalls,
    };
  }

  private async runInWorker(input: GuestRunInput, dispatcher: HostAbiDispatcher): Promise<GuestRunReport> {
    const worker = new Worker(WORKER_URL, {
      workerData: input,
      // Plain Node with nothing inherited: no loaders, flags or environment secrets.
      execArgv: [],
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
    });
    let cpuTimer: PausableTimer | undefined;
    let wallTimer: NodeJS.Timeout | undefined;
    let settled = false;
    try {
      return await new Promise<GuestRunReport>((resolve, reject) => {
        const cpu = new PausableTimer(this.guestCpuTimeoutMs, () =>
          reject(wallTimeout('guest CPU time', this.guestCpuTimeoutMs)));
        cpuTimer = cpu;
        wallTimer = setTimeout(() => reject(wallTimeout('wall-clock time', this.wallTimeoutMs)), this.wallTimeoutMs);

        const serve = async (message: Extract<WorkerToParent, { type: 'rpc' }>): Promise<void> => {
          cpu.pause();
          let response: ParentToWorker;
          try {
            const reply = await dispatcher.dispatch(message.name, message.args, message.payloads);
            response = {
              type: 'reply',
              id: message.id,
              reply: reply.data ? { ret: reply.ret, data: isolated(reply.data) } : { ret: reply.ret },
            };
          } catch (error) {
            // Host exception texts stay out of the worker.
            response = error instanceof WasmSandboxError
              ? { type: 'trap', id: message.id, code: error.code, detail: error.detail }
              : { type: 'trap', id: message.id, code: 'GUEST_TRAP_UNREACHABLE', detail: 'host callback failed' };
          }
          if (settled) return;
          cpu.resume();
          worker.postMessage(response);
        };

        worker.on('message', (message: WorkerToParent) => {
          if (message.type === 'ready') cpu.resume();
          else if (message.type === 'rpc') void serve(message);
          else resolve(message.report);
        });
        worker.on('error', (error: Error) =>
          reject(new WasmSandboxError('GUEST_TRAP_UNREACHABLE', `worker failed: ${error.message}`)));
        worker.on('exit', (code) =>
          reject(new WasmSandboxError('GUEST_TRAP_UNREACHABLE', `worker exited early with code ${code}`)));
      });
    } finally {
      settled = true;
      cpuTimer?.pause();
      clearTimeout(wallTimer);
      await worker.terminate();
    }
  }

  private async runInProcess(input: GuestRunInput, dispatcher: HostAbiDispatcher): Promise<GuestRunReport> {
    let cpuTimer: PausableTimer | undefined;
    let wallTimer: NodeJS.Timeout | undefined;
    const startedAt = performance.now();
    let settled = false;
    try {
      return await new Promise<GuestRunReport>((resolve, reject) => {
        const cpu = new PausableTimer(this.guestCpuTimeoutMs, () =>
          reject(wallTimeout('guest CPU time', this.guestCpuTimeoutMs)));
        cpuTimer = cpu;
        wallTimer = setTimeout(() => reject(wallTimeout('wall-clock time', this.wallTimeoutMs)), this.wallTimeoutMs);
        // The timers cannot fire while the guest holds this thread.
        const checkDeadlines = (): void => {
          let error: WasmSandboxError | undefined;
          if (cpu.expired) error = wallTimeout('guest CPU time', this.guestCpuTimeoutMs);
          else if (performance.now() - startedAt > this.wallTimeoutMs) {
            error = wallTimeout('wall-clock time', this.wallTimeoutMs);
          }
          if (!error) return;
          reject(error);
          throw error;
        };
        void runGuest(
          input,
          async (name, args, payloads) => {
            cpu.pause();
            try {
              return await dispatcher.dispatch(name, args, payloads);
            } finally {
              if (!settled) cpu.resume();
            }
          },
          { onReady: () => cpu.resume(), onHostCall: checkDeadlines },
        ).then(resolve);
      });
    } finally {
      settled = true;
      cpuTimer?.pause();
      clearTimeout(wallTimer);
    }
  }
}
