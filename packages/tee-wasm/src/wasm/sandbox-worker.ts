/**
 * Guest side of the sandbox: runs one instrumented module for one request.
 *
 * This file is also the worker entry point: compiled from `dist`, or loaded by
 * Node's own type stripping under vitest and tsx. It must therefore stay self-contained: only
 * `node:` imports, only erasable TypeScript syntax. `abi.ts` and `sandbox.ts`
 * import from here, so both backends run the same memory and marshalling code.
 *
 * It holds no authority. Sink state, handles and fan-out limits live in the
 * parent's dispatcher (`abi.ts`), and response bytes of sealed handles never
 * reach this side.
 */
import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';

// ---------------------------------------------------------------------------
// WebAssembly typings (absent from lib ES2023 and @types/node 20)
// ---------------------------------------------------------------------------

export type WasmImportFunction = (...args: number[]) => number | Promise<number>;

export interface WasmMemory {
  readonly buffer: ArrayBuffer;
  grow(deltaPages: number): number;
}
export interface WasmModule { readonly __wasmModule?: never }
export interface WasmInstance { readonly exports: Record<string, unknown> }

export interface WasmApi {
  validate(bytes: Uint8Array): boolean;
  readonly Module: new (bytes: Uint8Array) => WasmModule;
  readonly Instance: new (module: WasmModule, imports?: Record<string, Record<string, unknown>>) => WasmInstance;
  readonly Memory: new (descriptor: { initial: number; maximum?: number }) => WasmMemory;
  readonly RuntimeError: new (message?: string) => Error;
  /** JSPI: wraps an async import so that calling it suspends the guest stack. */
  readonly Suspending: new (fn: WasmImportFunction) => object;
  /** JSPI: wraps an export so that it returns a promise. */
  promising(fn: unknown): (...args: number[]) => Promise<number>;
}

export const wasmApi: WasmApi = (globalThis as unknown as { WebAssembly: WasmApi }).WebAssembly;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Mirror of `WasmSandboxErrorCode` in types.ts; abi.ts asserts they are equal. */
export type SandboxErrorCode =
  | 'OUT_OF_BOUNDS_SLICE'
  | 'DOUBLE_STREAM_OR_SINK_LOCKED'
  | 'SEALED_HANDLE_READ_FORBIDDEN'
  | 'INVALID_HANDLE_FORGERY'
  | 'REENTRANT_HOST_CALL'
  | 'ZERO_UPSTREAM_SYNTHESIS'
  | 'TRANSFORM_CAP_EXCEEDED'
  | 'OUT_OF_FUEL'
  | 'CALL_DEPTH_EXCEEDED'
  | 'WALL_TIMEOUT'
  | 'GUEST_TRAP_UNREACHABLE';

/** Non-recoverable trap. The guest cannot observe or catch it. */
export class WasmSandboxError extends Error {
  readonly code: SandboxErrorCode;
  /** The message without the code prefix. */
  readonly detail: string | undefined;
  /** Fuel used up to the trap; undefined when the guest was killed by a timer. */
  readonly fuelConsumed: bigint | undefined;

  constructor(code: SandboxErrorCode, detail?: string, fuelConsumed?: bigint) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = 'WasmSandboxError';
    this.code = code;
    this.detail = detail;
    this.fuelConsumed = fuelConsumed;
  }
}

// ---------------------------------------------------------------------------
// Overflow-safe guest memory access
// ---------------------------------------------------------------------------

/** Largest guest memory any mode allows (1024 pages). */
export const MAX_GUEST_SLICE_BYTES = 64 * 1024 * 1024;

function assertSlice(mem: WasmMemory, ptr: number, len: number, maxLen: number): void {
  // The upper bounds keep `>>> 0` below from wrapping a value that is no i32.
  if (
    !Number.isInteger(ptr) || !Number.isInteger(len) || ptr < 0 || len < 0 || len > maxLen
    || ptr > 0xffff_ffff || len > 0xffff_ffff
  ) {
    throw new WasmSandboxError('OUT_OF_BOUNDS_SLICE', `invalid guest slice ptr=${ptr} len=${len} maxLen=${maxLen}`);
  }
  if (BigInt(ptr >>> 0) + BigInt(len >>> 0) > BigInt(mem.buffer.byteLength)) {
    throw new WasmSandboxError('OUT_OF_BOUNDS_SLICE', `ptr=${ptr} len=${len} exceeds ${mem.buffer.byteLength} bytes`);
  }
}

/** Copies a guest slice into host memory that later guest writes cannot reach. */
export function readGuestBytes(mem: WasmMemory, ptr: number, len: number, maxLen: number = MAX_GUEST_SLICE_BYTES): Buffer {
  assertSlice(mem, ptr, len, maxLen);
  const out = Buffer.alloc(len);
  out.set(new Uint8Array(mem.buffer, ptr, len));
  return out;
}

/** Writes `bytes` into the guest-declared region `(ptr, cap)`; returns the byte count. */
export function writeGuestBytes(
  mem: WasmMemory,
  ptr: number,
  bytes: Uint8Array,
  cap: number = bytes.length,
  maxLen: number = MAX_GUEST_SLICE_BYTES,
): number {
  assertSlice(mem, ptr, cap, maxLen);
  if (bytes.length > cap) {
    throw new WasmSandboxError('OUT_OF_BOUNDS_SLICE', `write of ${bytes.length} bytes into a ${cap} byte region`);
  }
  new Uint8Array(mem.buffer, ptr, bytes.length).set(bytes);
  return bytes.length;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Strict UTF-8 read; throws `TypeError` on malformed text. */
export function readGuestUtf8(mem: WasmMemory, ptr: number, len: number, maxLen: number = MAX_GUEST_SLICE_BYTES): string {
  return strictUtf8.decode(readGuestBytes(mem, ptr, len, maxLen));
}

// ---------------------------------------------------------------------------
// Deterministic randomness
// ---------------------------------------------------------------------------

/** Counter-mode SHA-256 byte stream over a per-request seed. */
export class DetRandom {
  private readonly seed: Uint8Array;
  private counter = 0n;
  private block: Uint8Array = new Uint8Array(0);

  constructor(seed: Uint8Array) {
    this.seed = Uint8Array.from(seed);
  }

  next(length: number): Buffer {
    const out = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      if (this.block.length === 0) {
        const counterBytes = Buffer.alloc(8);
        counterBytes.writeBigUInt64BE(this.counter++);
        this.block = createHash('sha256')
          .update('antseed-det-random-v1')
          .update(this.seed)
          .update(counterBytes)
          .digest();
      }
      const take = Math.min(this.block.length, length - filled);
      out.set(this.block.subarray(0, take), filled);
      this.block = this.block.subarray(take);
      filled += take;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Host imports
// ---------------------------------------------------------------------------

const ERR_EPERM = -1;
const ERR_NOT_FOUND = -2;
const ERR_INVALID_ARG = -3;
const ERR_BUF_TOO_SMALL = -12;

export const MAX_ENVELOPE_BYTES = 4 * 1024 * 1024;
export const MAX_TRANSFORM_META_BYTES = 1024;
export const MAX_RESPONSE_HEADER_BYTES = 16 * 1024;
export const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_DET_RANDOM_BYTES = 4096;
/** Over all `det_random` calls of one request. Host work per call is not metered as fuel. */
export const MAX_DET_RANDOM_TOTAL_BYTES = 65_536;

export interface HostRpcReply {
  /** The import's i32 result; ignored when `data` is present. */
  ret: number;
  /** Bytes for the guest's output region; the import then returns their count. */
  data?: Uint8Array;
}

/** Forwards a stateful import to the dispatcher. Payloads are host-owned copies. */
export type HostRpc = (
  name: string,
  args: readonly number[],
  payloads: readonly Uint8Array[],
) => HostRpcReply | Promise<HostRpcReply>;

/** Everything a guest run needs. No keys, credentials or cross-request state. */
export interface GuestRunInput {
  instrumentedBytes: Uint8Array;
  allowedImports: readonly string[];
  maxFuel: bigint;
  reqMetaBytes: Uint8Array;
  reqBodyBytes: Uint8Array;
  /** Keyed by the decimal `asset_id`. */
  readonlyAssets: Readonly<Record<string, Uint8Array>>;
  detRandomSeed: Uint8Array;
}

export interface GuestImportOptions extends Omit<GuestRunInput, 'instrumentedBytes' | 'maxFuel'> {
  getMemory: () => WasmMemory;
  rpc: HostRpc;
  /** Runs at every host call, before anything else. */
  onHostCall?: () => void;
}

export interface GuestImports {
  /** Answered from local read-only data. */
  sync: Record<string, WasmImportFunction>;
  /**
   * Routed to the dispatcher through JSPI. From the guest's point of view they
   * are ordinary synchronous calls, including the ones the ABI table marks Sync.
   */
  suspending: Record<string, WasmImportFunction>;
}

export function createGuestImports(opts: GuestImportOptions): GuestImports {
  const allowed = new Set(opts.allowedImports);
  const random = new DetRandom(opts.detRandomSeed);
  let randomBytesLeft = MAX_DET_RANDOM_TOTAL_BYTES;
  let inAsyncCall = false;

  /** Checks shared by all imports; false means the mode does not allow this one. */
  const enter = (name: string): boolean => {
    opts.onHostCall?.();
    if (inAsyncCall) throw new WasmSandboxError('REENTRANT_HOST_CALL', name);
    return allowed.has(name);
  };

  const readInto = (source: Uint8Array, offset: number, outPtr: number, len: number): number => {
    const mem = opts.getMemory();
    writeGuestBytes(mem, outPtr, new Uint8Array(0), len); // bounds of the whole declared region
    if (offset < 0) return ERR_INVALID_ARG;
    return writeGuestBytes(mem, outPtr, source.subarray(offset, offset + len), len);
  };

  /**
   * `slices` are copied out before the first await. `out` is checked before the
   * call and written through a fresh `mem.buffer` after it, because the memory
   * may have grown (and its old buffer been detached) while suspended.
   */
  const callHost = async (
    name: string,
    args: readonly number[],
    slices: ReadonlyArray<{ ptr: number; len: number; maxLen: number }> = [],
    out?: { ptr: number; cap: number },
  ): Promise<number> => {
    if (!enter(name)) return ERR_EPERM;
    const payloads = slices.map((s) => readGuestBytes(opts.getMemory(), s.ptr, s.len, s.maxLen));
    if (out) writeGuestBytes(opts.getMemory(), out.ptr, new Uint8Array(0), out.cap);
    inAsyncCall = true;
    let reply: HostRpcReply;
    try {
      reply = await opts.rpc(name, args, payloads);
    } finally {
      inAsyncCall = false;
    }
    if (reply.data === undefined || out === undefined) return reply.ret;
    return writeGuestBytes(opts.getMemory(), out.ptr, reply.data, out.cap);
  };

  const upstreamCall = (name: string): WasmImportFunction =>
    (profileId = 0, envPtr = 0, envLen = 0, envMode = 0) =>
      callHost(name, [profileId, envMode], [{ ptr: envPtr, len: envLen, maxLen: MAX_ENVELOPE_BYTES }]);

  return {
    sync: {
      req_meta: (outPtr = 0, outCap = 0) => {
        if (!enter('req_meta')) return ERR_EPERM;
        writeGuestBytes(opts.getMemory(), outPtr, new Uint8Array(0), outCap);
        if (opts.reqMetaBytes.length > outCap) return ERR_BUF_TOO_SMALL;
        return writeGuestBytes(opts.getMemory(), outPtr, opts.reqMetaBytes, outCap);
      },
      req_body_read: (offset = 0, outPtr = 0, len = 0) =>
        enter('req_body_read') ? readInto(opts.reqBodyBytes, offset, outPtr, len) : ERR_EPERM,
      asset_read: (assetId = 0, offset = 0, outPtr = 0, len = 0) => {
        if (!enter('asset_read')) return ERR_EPERM;
        const key = String(assetId);
        const asset = Object.hasOwn(opts.readonlyAssets, key) ? opts.readonlyAssets[key] : undefined;
        return readInto(asset ?? new Uint8Array(0), offset, outPtr, len) || (asset ? 0 : ERR_NOT_FOUND);
      },
      det_random: (outPtr = 0, len = 0) => {
        if (!enter('det_random')) return ERR_EPERM;
        writeGuestBytes(opts.getMemory(), outPtr, new Uint8Array(0), len);
        if (len > MAX_DET_RANDOM_BYTES || len > randomBytesLeft) return ERR_INVALID_ARG;
        randomBytesLeft -= len;
        return writeGuestBytes(opts.getMemory(), outPtr, random.next(len), len);
      },
    },
    suspending: {
      upstream_call_sealed: upstreamCall('upstream_call_sealed'),
      upstream_stream_to_buyer: upstreamCall('upstream_stream_to_buyer'),
      upstream_call_inspectable: upstreamCall('upstream_call_inspectable'),
      upstream_handle_info: (handle = 0, outPtr = 0, outCap = 0) =>
        callHost('upstream_handle_info', [handle, outCap], [], { ptr: outPtr, cap: outCap }),
      upstream_read_body: (handle = 0, offset = 0, outPtr = 0, len = 0) =>
        callHost('upstream_read_body', [handle, offset, len], [], { ptr: outPtr, cap: len }),
      respond_from_handle: (handle = 0) => callHost('respond_from_handle', [handle]),
      respond_transform_handle: (handle = 0, opId = 0, metaPtr = 0, metaLen = 0) => {
        // Oversized metadata is a recoverable argument error, so it is left for
        // the dispatcher to refuse (by length) instead of being copied.
        const len = metaLen > MAX_TRANSFORM_META_BYTES ? 0 : metaLen;
        return callHost('respond_transform_handle', [handle, opId, metaLen], [
          { ptr: metaPtr, len, maxLen: MAX_TRANSFORM_META_BYTES },
        ]);
      },
      respond_bytes: (status = 0, hdrPtr = 0, hdrLen = 0, bodyPtr = 0, bodyLen = 0) =>
        callHost('respond_bytes', [status], [
          { ptr: hdrPtr, len: hdrLen, maxLen: MAX_RESPONSE_HEADER_BYTES },
          { ptr: bodyPtr, len: bodyLen, maxLen: MAX_RESPONSE_BODY_BYTES },
        ]),
      respond_error: (httpStatus = 0, errorCode = 0) => callHost('respond_error', [httpStatus, errorCode]),
    },
  };
}

// ---------------------------------------------------------------------------
// One guest run
// ---------------------------------------------------------------------------

export type GuestRunReport =
  | { ok: true; returnCode: number; fuelRemaining: bigint }
  | { ok: false; code: SandboxErrorCode; detail: string | undefined; fuelRemaining: bigint };

export const MAX_CALL_DEPTH = 128;

/** Instantiates a fresh module and runs its entry point. Never rejects. */
export async function runGuest(
  input: GuestRunInput,
  rpc: HostRpc,
  hooks: { onReady?: () => void; onHostCall?: () => void } = {},
): Promise<GuestRunReport> {
  let instance: WasmInstance | undefined;
  const readCounter = <T extends number | bigint>(name: string, fallback: T): T => {
    const fn = instance?.exports[name];
    return typeof fn === 'function' ? (fn as () => T)() : fallback;
  };
  const fuelRemaining = (): bigint => readCounter('__antseed_fuel_remaining', input.maxFuel);

  try {
    const imports = createGuestImports({
      ...input,
      rpc,
      ...(hooks.onHostCall ? { onHostCall: hooks.onHostCall } : {}),
      getMemory: () => {
        const memory = instance?.exports['memory'];
        if (memory === undefined) throw new Error('guest memory is not available');
        return memory as WasmMemory;
      },
    });
    const importObject: Record<string, unknown> = { ...imports.sync };
    for (const [name, fn] of Object.entries(imports.suspending)) {
      importObject[name] = new wasmApi.Suspending(fn);
    }
    instance = new wasmApi.Instance(new wasmApi.Module(input.instrumentedBytes), { antseed_rt: importObject });
    const handleRequest = wasmApi.promising(instance.exports['antseed_handle_request']);
    hooks.onReady?.();
    const returnCode = await handleRequest();
    return { ok: true, returnCode, fuelRemaining: fuelRemaining() };
  } catch (error) {
    const remaining = fuelRemaining();
    let detail: string | undefined = error instanceof Error ? error.message : String(error);
    let code: SandboxErrorCode = 'GUEST_TRAP_UNREACHABLE';
    if (error instanceof WasmSandboxError) {
      code = error.code;
      detail = error.detail;
    } else if (remaining < 0n) {
      code = 'OUT_OF_FUEL';
    } else if (readCounter('__antseed_depth_get', 0) > MAX_CALL_DEPTH || error instanceof RangeError) {
      // RangeError: huge frames can exhaust the native stack below the depth cap.
      code = 'CALL_DEPTH_EXCEEDED';
    }
    return { ok: false, code, detail, fuelRemaining: remaining };
  }
}

// ---------------------------------------------------------------------------
// Worker entry point
// ---------------------------------------------------------------------------

export type WorkerToParent =
  | { type: 'ready' }
  | { type: 'rpc'; id: number; name: string; args: readonly number[]; payloads: readonly Uint8Array[] }
  | { type: 'report'; report: GuestRunReport };

export type ParentToWorker =
  | { type: 'reply'; id: number; reply: HostRpcReply }
  /** The dispatcher trapped; it keeps the reason and overrides the report. */
  | { type: 'trap'; id: number; code: SandboxErrorCode; detail: string | undefined };

/** The module is also imported on the main thread and inside foreign workers. */
function isGuestRunInput(value: unknown): value is GuestRunInput {
  return typeof value === 'object' && value !== null && 'instrumentedBytes' in value && 'detRandomSeed' in value;
}

if (parentPort && isGuestRunInput(workerData)) {
  const port = parentPort;
  const post = (message: WorkerToParent): void => port.postMessage(message);
  let nextId = 1;
  let pending: { id: number; resolve: (reply: HostRpcReply) => void; reject: (error: Error) => void } | undefined;

  port.on('message', (message: ParentToWorker) => {
    if (pending?.id !== message.id) return;
    const { resolve, reject } = pending;
    pending = undefined;
    if (message.type === 'reply') resolve(message.reply);
    else reject(new WasmSandboxError(message.code, message.detail));
  });

  const rpc: HostRpc = (name, args, payloads) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending = { id, resolve, reject };
      post({ type: 'rpc', id, name, args, payloads });
    });

  void runGuest(workerData, rpc, { onReady: () => post({ type: 'ready' }) }).then((report) => {
    post({ type: 'report', report });
    port.close();
  });
}
