/**
 * The frozen 13-function `antseed_rt` host ABI (SPEC section 5.2) and the
 * dispatcher that enforces its rules. The dispatcher runs in the trusted parent
 * for both backends and is the only owner of sink, handle and fan-out state.
 */
import {
  ABI_ERR,
  HOST_IMPORT_NAMES,
  MODE_CAPABILITIES,
  RESPOND_ERROR_CODE,
  RESPOND_ERROR_HTTP_STATUSES,
  TRANSFORM_OP_ID,
  type AbiErrCode,
  type EnvModeInt,
  type ExecutionMode,
  type HostImportName,
  type OutputDisposition,
  type PromptEnvelopeMode,
  type RespondErrorCode,
  type RespondErrorHttpStatus,
  type TransformOpId,
  type WasmSandboxErrorCode,
  isRetryableUpstreamResult,
  isSingleDeliveryMode,
} from '../types.js';
import { canonicalJcs, utf8Bytes } from '../crypto/canonical.js';
import {
  MAX_TRANSFORM_META_BYTES,
  WasmSandboxError,
  type HostRpcReply,
  type SandboxErrorCode,
} from './sandbox-worker.js';

// Implemented in the self-contained worker file so both backends share them.
export {
  DetRandom,
  MAX_DET_RANDOM_BYTES,
  MAX_DET_RANDOM_TOTAL_BYTES,
  WasmSandboxError,
  readGuestBytes,
  readGuestUtf8,
  writeGuestBytes,
} from './sandbox-worker.js';

type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** Fails to compile if the worker's copy of the error codes drifts from types.ts. */
const _errorCodesMatch: Equals<SandboxErrorCode, WasmSandboxErrorCode> = true;
void _errorCodesMatch;

// ---------------------------------------------------------------------------
// ABI table
// ---------------------------------------------------------------------------

export type WasmValType = 'i32' | 'i64' | 'f32' | 'f64';

export interface HostImportSpec {
  name: HostImportName;
  params: readonly WasmValType[];
  results: readonly WasmValType[];
  /** True when the call waits for upstream I/O. */
  async: boolean;
  allowedModes: readonly ExecutionMode[];
}

const PARAM_COUNTS: Readonly<Record<HostImportName, number>> = {
  req_meta: 2,
  req_body_read: 3,
  asset_read: 4,
  det_random: 2,
  upstream_call_sealed: 4,
  upstream_stream_to_buyer: 4,
  upstream_handle_info: 3,
  upstream_call_inspectable: 4,
  upstream_read_body: 4,
  respond_from_handle: 1,
  respond_transform_handle: 4,
  respond_bytes: 5,
  respond_error: 2,
};

const ASYNC_IMPORTS: readonly HostImportName[] = [
  'upstream_call_sealed',
  'upstream_stream_to_buyer',
  'upstream_call_inspectable',
];

const EXECUTION_MODES = Object.keys(MODE_CAPABILITIES) as ExecutionMode[];

export const ANTSEED_RT_IMPORTS: ReadonlyMap<string, HostImportSpec> = new Map(
  HOST_IMPORT_NAMES.map((name): [string, HostImportSpec] => [
    name,
    {
      name,
      params: Array.from({ length: PARAM_COUNTS[name] }, () => 'i32' as const),
      results: ['i32'],
      async: ASYNC_IMPORTS.includes(name),
      allowedModes: EXECUTION_MODES.filter((mode) => MODE_CAPABILITIES[mode].allowedHostImports.includes(name)),
    },
  ]),
);

export function allowedImportsForMode(mode: ExecutionMode): readonly HostImportName[] {
  return MODE_CAPABILITIES[mode].allowedHostImports;
}

// ---------------------------------------------------------------------------
// Host callbacks (implemented by the enclave runtime, or by a test)
// ---------------------------------------------------------------------------

export type MaybePromise<T> = T | Promise<T>;
export type AbiFailure = Exclude<AbiErrCode, 0>;

export interface HostCallContext {
  /** Aborted when the sandbox gives up on the request; cancel upstream I/O on it. */
  signal: AbortSignal;
}

/** A finished HTTP exchange. Non-200 statuses are results, not failures. */
export interface UpstreamExchange {
  ok: true;
  httpStatus: number;
  streamCompletedCleanly: boolean;
  servedModel?: string;
  /** Opaque host data (sealed body, provenance). Never sent to the guest side. */
  ref?: unknown;
}
export interface UpstreamFailure {
  ok: false;
  errno: AbiFailure;
}
export type SealedCallOutcome = UpstreamExchange | UpstreamFailure;
export type StreamOutcome = UpstreamExchange | UpstreamFailure;
export type InspectableCallOutcome = (UpstreamExchange & { body: Uint8Array }) | UpstreamFailure;

/**
 * `respond*` callbacks return `0` once the response is accepted, or a negative
 * errno to refuse it and leave the sink open. A response counts only when
 * `WasmSandbox.run` resolves: the guest may still trap after responding.
 */
export interface HostAbiCallbacks {
  /**
   * Optional synchronous envelope check, before the call uses up fan-out budget
   * or locks the sink. Returns `0` or a negative errno.
   */
  precheckEnvelope?(profileId: number, envBytes: Uint8Array, envMode: EnvModeInt): AbiErrCode;
  callUpstreamSealed(
    profileId: number, envBytes: Uint8Array, envMode: EnvModeInt, ctx: HostCallContext,
  ): MaybePromise<SealedCallOutcome>;
  streamUpstreamToBuyer(
    profileId: number, envBytes: Uint8Array, envMode: EnvModeInt, ctx: HostCallContext,
  ): MaybePromise<StreamOutcome>;
  callUpstreamInspectable(
    profileId: number, envBytes: Uint8Array, envMode: EnvModeInt, ctx: HostCallContext,
  ): MaybePromise<InspectableCallOutcome>;
  respondFromHandle(handle: HostHandle): MaybePromise<AbiErrCode>;
  /** May throw `WasmSandboxError('TRANSFORM_CAP_EXCEEDED')`. */
  respondTransformHandle(handle: HostHandle, opId: TransformOpId, metaBytes: Uint8Array): MaybePromise<AbiErrCode>;
  respondBytes(status: number, headersBytes: Uint8Array, bodyBytes: Uint8Array): MaybePromise<AbiErrCode>;
  respondError(httpStatus: RespondErrorHttpStatus, errorCodeEnum: RespondErrorCode): MaybePromise<void>;
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export type SinkState = 'OPEN' | 'STREAMING' | 'COMMITTED' | 'ABORTED';

export interface HostHandle {
  readonly id: number;
  readonly kind: 'sealed' | 'inspectable';
  /** Zero-based index of the upstream call within the request. */
  readonly callIndex: number;
  readonly profileId: number;
  readonly envMode: EnvModeInt;
  readonly httpStatus: number;
  readonly streamCompletedCleanly: boolean;
  readonly servedModel?: string;
  /** Inspectable handles only. */
  readonly body?: Uint8Array;
  readonly ref?: unknown;
}

export interface HostAbiState {
  sinkState: SinkState;
  inAsyncCall: boolean;
  readonly handles: Map<number, HostHandle>;
  nextHandleId: number;
  /** Attempts, including failed ones. */
  upstreamCalls: number;
  /** Calls that ended with a complete 200 response. */
  completedUpstreamCalls: number;
  /** The previous call failed in a way that a retry may fix. */
  lastCallRetryable: boolean;
  outputDisposition?: OutputDisposition;
  /** Upstream call whose response was delivered. */
  respondedCallIndex?: number;
  /** First trap or host exception; it decides the outcome of the run. */
  failure?: unknown;
}

export interface HostAbiDispatcherOptions {
  executionMode: ExecutionMode;
  callbacks: HostAbiCallbacks;
  /** Policy limit; capped by the mode's own limit. */
  maxUpstreamCalls?: number;
}

export interface HostAbiDispatcher {
  readonly state: Readonly<HostAbiState>;
  dispatch(name: string, args: readonly number[], payloads: readonly Uint8Array[]): Promise<HostRpcReply>;
  /** Ends the request: destroys all handles and refuses further calls. */
  close(reason?: WasmSandboxError): void;
}

const ENVELOPE_MODE_BY_INT: readonly PromptEnvelopeMode[] = [
  'PASS_THROUGH_EXACT',
  'PREFIX_AUGMENT',
  'AGENT_TRANSFORMED',
];

/** Failures after the stream sink locked. All other errnos tell the guest it is still open. */
const STREAM_FAILURES: readonly number[] = [
  ABI_ERR.ERR_UPSTREAM_TLS,
  ABI_ERR.ERR_STREAM_ABORTED,
  ABI_ERR.ERR_UPSTREAM_HTTP,
];

/** Failures without any HTTP response that a retry may fix. */
const RETRYABLE_ERRNOS: readonly number[] = [ABI_ERR.ERR_UPSTREAM_TLS, ABI_ERR.ERR_STREAM_ABORTED];

const EMPTY = new Uint8Array(0);

function oneOf<T extends number>(values: readonly T[], value: number): value is T {
  return (values as readonly number[]).includes(value);
}

export function createHostAbiDispatcher(options: HostAbiDispatcherOptions): HostAbiDispatcher {
  const { executionMode, callbacks } = options;
  const capability = MODE_CAPABILITIES[executionMode];
  const allowed = new Set<string>(capability.allowedHostImports);
  const maxUpstreamCalls = Math.min(options.maxUpstreamCalls ?? Infinity, capability.maxUpstreamCalls);
  const abort = new AbortController();
  const callContext: HostCallContext = { signal: abort.signal };
  let closedBy: WasmSandboxError | undefined;

  const state: HostAbiState = {
    sinkState: 'OPEN',
    inAsyncCall: false,
    handles: new Map(),
    nextHandleId: 1,
    upstreamCalls: 0,
    completedUpstreamCalls: 0,
    lastCallRetryable: false,
  };

  const assertNotClosed = (): void => {
    if (closedBy) throw closedBy;
  };

  const assertSinkOpen = (name: string): void => {
    if (state.sinkState !== 'OPEN') {
      throw new WasmSandboxError('DOUBLE_STREAM_OR_SINK_LOCKED', `${name} while the sink is ${state.sinkState}`);
    }
  };

  /** Returns a call index, or the errno that refuses the call. */
  const admitUpstreamCall = (profileId: number, envMode: number, env: Uint8Array): { callIndex: number } | AbiFailure => {
    const envelopeMode = ENVELOPE_MODE_BY_INT[envMode];
    if (envelopeMode === undefined || profileId < 0) return ABI_ERR.ERR_INVALID_ARG;
    if (!capability.allowedEnvelopeModes.includes(envelopeMode)) return ABI_ERR.ERR_EPERM;
    if (
      state.upstreamCalls >= maxUpstreamCalls ||
      state.completedUpstreamCalls >= capability.maxSuccessfulUpstreamCalls ||
      (isSingleDeliveryMode(executionMode) && state.upstreamCalls > 0 && !state.lastCallRetryable)
    ) {
      return ABI_ERR.ERR_FANOUT_LIMIT;
    }
    const verdict = callbacks.precheckEnvelope?.(profileId, env, envMode as EnvModeInt) ?? 0;
    if (verdict !== 0) return verdict;
    state.lastCallRetryable = false; // until this call reports how it ended
    return { callIndex: state.upstreamCalls++ };
  };

  const recordOutcome = (outcome: SealedCallOutcome): void => {
    if (!outcome.ok) {
      state.lastCallRetryable = RETRYABLE_ERRNOS.includes(outcome.errno);
      return;
    }
    if (outcome.httpStatus === 200 && outcome.streamCompletedCleanly) state.completedUpstreamCalls++;
    state.lastCallRetryable = isRetryableUpstreamResult(outcome.httpStatus, outcome.streamCompletedCleanly);
  };

  const verbatimDisposition = (envMode: EnvModeInt): OutputDisposition =>
    executionMode === 'mode_a_open_reseller' && envMode === 0 ? 'verbatim_upstream_passthrough' : 'verbatim_handle';

  const commit = (disposition: OutputDisposition, callIndex?: number): void => {
    state.sinkState = 'COMMITTED';
    state.outputDisposition = disposition;
    if (callIndex !== undefined) state.respondedCallIndex = callIndex;
  };

  const callUpstream = async (
    kind: HostHandle['kind'], profileId: number, envMode: number, env: Uint8Array,
  ): Promise<number> => {
    // A response is already on its way, so another paid call cannot serve it.
    if (state.sinkState !== 'OPEN') return ABI_ERR.ERR_EPERM;
    const admitted = admitUpstreamCall(profileId, envMode, env);
    if (typeof admitted === 'number') return admitted;
    const mode = envMode as EnvModeInt;
    let outcome: SealedCallOutcome | InspectableCallOutcome;
    let body: Uint8Array | undefined;
    if (kind === 'sealed') {
      outcome = await callbacks.callUpstreamSealed(profileId, env, mode, callContext);
    } else {
      const inspectable = await callbacks.callUpstreamInspectable(profileId, env, mode, callContext);
      if (inspectable.ok) body = inspectable.body;
      outcome = inspectable;
    }
    assertNotClosed();
    recordOutcome(outcome);
    if (!outcome.ok) return outcome.errno;
    const id = state.nextHandleId++;
    state.handles.set(id, {
      id,
      kind,
      callIndex: admitted.callIndex,
      profileId,
      envMode: mode,
      httpStatus: outcome.httpStatus,
      streamCompletedCleanly: outcome.streamCompletedCleanly,
      ...(outcome.servedModel === undefined ? {} : { servedModel: outcome.servedModel }),
      ...(body === undefined ? {} : { body }),
      ref: outcome.ref,
    });
    return id;
  };

  const streamToBuyer = async (profileId: number, envMode: number, env: Uint8Array): Promise<number> => {
    assertSinkOpen('upstream_stream_to_buyer');
    const admitted = admitUpstreamCall(profileId, envMode, env);
    if (typeof admitted === 'number') return admitted;
    const mode = envMode as EnvModeInt;
    state.sinkState = 'STREAMING';
    const fail = (errno: number): number => {
      state.sinkState = 'ABORTED';
      state.outputDisposition = 'error_sanitized';
      return STREAM_FAILURES.includes(errno) ? errno : ABI_ERR.ERR_STREAM_ABORTED;
    };
    let outcome: StreamOutcome;
    try {
      outcome = await callbacks.streamUpstreamToBuyer(profileId, env, mode, callContext);
      assertNotClosed();
    } catch (error) {
      fail(ABI_ERR.ERR_STREAM_ABORTED);
      throw error;
    }
    if (!outcome.ok) return fail(outcome.errno);
    if (outcome.httpStatus !== 200) return fail(ABI_ERR.ERR_UPSTREAM_HTTP);
    if (!outcome.streamCompletedCleanly) return fail(ABI_ERR.ERR_STREAM_ABORTED);
    recordOutcome(outcome);
    commit(verbatimDisposition(mode), admitted.callIndex);
    return ABI_ERR.OK;
  };

  /** A sealed handle for a `respond_*` call; anything else is forged. */
  const sealedHandle = (name: string, id: number): HostHandle => {
    const handle = state.handles.get(id);
    if (handle?.kind !== 'sealed') {
      throw new WasmSandboxError('INVALID_HANDLE_FORGERY', `${name} on ${handle ? 'an inspectable' : 'unknown'} handle ${id}`);
    }
    return handle;
  };

  /** Only a complete 200 response may be delivered as a success. */
  const undeliverable = (handle: HostHandle): AbiFailure | undefined => {
    if (handle.httpStatus !== 200) return ABI_ERR.ERR_UPSTREAM_HTTP;
    if (!handle.streamCompletedCleanly) return ABI_ERR.ERR_STREAM_ABORTED;
    return undefined;
  };

  const deliver = async (
    result: MaybePromise<AbiErrCode>, disposition: OutputDisposition, callIndex?: number,
  ): Promise<number> => {
    const errno = await result;
    assertNotClosed();
    if (errno === ABI_ERR.OK) commit(disposition, callIndex);
    return errno;
  };

  const handleInfo = (id: number, outCap: number): HostRpcReply => {
    const handle = state.handles.get(id);
    if (!handle) return { ret: ABI_ERR.ERR_BAD_HANDLE };
    const info = utf8Bytes(canonicalJcs({
      httpStatus: handle.httpStatus,
      inspectable: handle.kind === 'inspectable',
      servedModel: handle.servedModel,
      streamCompletedCleanly: handle.streamCompletedCleanly,
      bodyBytes: handle.body?.length, // a sealed body stays opaque, size included
    }));
    if (info.length > outCap) return { ret: ABI_ERR.ERR_BUF_TOO_SMALL };
    return { ret: info.length, data: info };
  };

  const readBody = (id: number, offset: number, len: number): HostRpcReply => {
    const handle = state.handles.get(id);
    if (!handle) throw new WasmSandboxError('INVALID_HANDLE_FORGERY', `upstream_read_body on unknown handle ${id}`);
    if (handle.kind === 'sealed' || !handle.body) {
      throw new WasmSandboxError('SEALED_HANDLE_READ_FORBIDDEN', `upstream_read_body on sealed handle ${id}`);
    }
    if (offset < 0 || len < 0) return { ret: ABI_ERR.ERR_INVALID_ARG };
    const data = handle.body.subarray(offset, offset + len);
    return { ret: data.length, data };
  };

  const transform = async (id: number, opId: number, metaLen: number, meta: Uint8Array): Promise<number> => {
    assertSinkOpen('respond_transform_handle');
    const handle = sealedHandle('respond_transform_handle', id);
    if (!oneOf(Object.values(TRANSFORM_OP_ID), opId)) return ABI_ERR.ERR_INVALID_ARG;
    const maxMeta = opId === TRANSFORM_OP_ID['pii-redact-v1'] ? 0 : MAX_TRANSFORM_META_BYTES;
    if (metaLen !== meta.length || metaLen > maxMeta) return ABI_ERR.ERR_INVALID_ARG;
    return undeliverable(handle)
      ?? deliver(callbacks.respondTransformHandle(handle, opId, meta), 'host_audited_transform', handle.callIndex);
  };

  const respondBytes = async (status: number, headers: Uint8Array, body: Uint8Array): Promise<number> => {
    assertSinkOpen('respond_bytes');
    if (state.completedUpstreamCalls === 0) {
      throw new WasmSandboxError('ZERO_UPSTREAM_SYNTHESIS', 'respond_bytes without a completed upstream call');
    }
    // Errors go through respond_error, which carries no guest text.
    if (status < 200 || status > 299) return ABI_ERR.ERR_INVALID_ARG;
    return deliver(callbacks.respondBytes(status, headers, body), 'wasm_synthesized');
  };

  const respondError = async (httpStatus: number, errorCode: number): Promise<number> => {
    assertSinkOpen('respond_error');
    if (!oneOf(RESPOND_ERROR_HTTP_STATUSES, httpStatus) || !oneOf(Object.values(RESPOND_ERROR_CODE), errorCode)) {
      return ABI_ERR.ERR_INVALID_ARG;
    }
    await callbacks.respondError(httpStatus, errorCode);
    assertNotClosed();
    commit('error_sanitized');
    return ABI_ERR.OK;
  };

  const route = async (name: string, args: readonly number[], payloads: readonly Uint8Array[]): Promise<HostRpcReply> => {
    const [a = 0, b = 0, c = 0] = args;
    const [p0 = EMPTY, p1 = EMPTY] = payloads;
    switch (name) {
      case 'upstream_call_sealed': return { ret: await callUpstream('sealed', a, b, p0) };
      case 'upstream_call_inspectable': return { ret: await callUpstream('inspectable', a, b, p0) };
      case 'upstream_stream_to_buyer': return { ret: await streamToBuyer(a, b, p0) };
      case 'upstream_handle_info': return handleInfo(a, b);
      case 'upstream_read_body': return readBody(a, b, c);
      case 'respond_from_handle': {
        assertSinkOpen(name);
        const handle = sealedHandle(name, a);
        return {
          ret: undeliverable(handle)
            ?? await deliver(callbacks.respondFromHandle(handle), verbatimDisposition(handle.envMode), handle.callIndex),
        };
      }
      case 'respond_transform_handle': return { ret: await transform(a, b, c, p0) };
      case 'respond_bytes': return { ret: await respondBytes(a, p0, p1) };
      case 'respond_error': return { ret: await respondError(a, b) };
      default: return { ret: ABI_ERR.ERR_EPERM }; // sync imports never reach the dispatcher
    }
  };

  return {
    state,
    async dispatch(name, args, payloads) {
      try {
        assertNotClosed();
        if (state.inAsyncCall) throw new WasmSandboxError('REENTRANT_HOST_CALL', name);
      } catch (error) {
        state.failure ??= error;
        throw error;
      }
      if (!allowed.has(name)) return { ret: ABI_ERR.ERR_EPERM };
      state.inAsyncCall = true;
      try {
        return await route(name, args, payloads);
      } catch (error) {
        state.failure ??= error;
        throw error;
      } finally {
        state.inAsyncCall = false;
      }
    },
    close(reason) {
      closedBy ??= reason ?? new WasmSandboxError('INVALID_HANDLE_FORGERY', 'the request has ended');
      if (reason) {
        if (state.sinkState === 'STREAMING') state.sinkState = 'ABORTED';
        abort.abort(reason);
      }
      state.handles.clear();
    },
  };
}
