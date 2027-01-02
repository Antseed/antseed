import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { canonicalJcs, parseJsonBytesStrict, parseJsonStrict, sha256, sha256Hex } from '../src/crypto/canonical.js';
import {
  ABI_ERR,
  HOST_IMPORT_NAMES,
  MODE_CAPABILITIES,
  type EnvModeInt,
  type ExecutionMode,
  type WasmSandboxErrorCode,
} from '../src/types.js';
import {
  ANTSEED_RT_IMPORTS,
  DetRandom,
  MAX_DET_RANDOM_BYTES,
  MAX_DET_RANDOM_TOTAL_BYTES,
  WasmSandboxError,
  allowedImportsForMode,
  createHostAbiDispatcher,
  readGuestBytes,
  readGuestUtf8,
  writeGuestBytes,
  type HostAbiCallbacks,
  type HostHandle,
  type InspectableCallOutcome,
  type SealedCallOutcome,
  type StreamOutcome,
} from '../src/wasm/abi.js';
import { MEMORY_GROW_FUEL, encodeS64, encodeU32, instrumentWasmFuel, validateAndInstrumentWasm } from '../src/wasm/fuel.js';
import {
  WasmSandbox,
  buildGuestRunInput,
  type SandboxBackend,
  type SandboxRequest,
  type WasmSandboxOptions,
} from '../src/wasm/sandbox.js';
import { createGuestImports, wasmApi, type WasmMemory } from '../src/wasm/sandbox-worker.js';
import {
  CONTROL_FLOW_RESULT,
  LEAK_PROBE_BYTES,
  STATIC_ATTACKS,
  STATIC_ENVELOPE,
  T,
  WasmModuleBuilder,
  buildControlFlow,
  buildDetRandomCalls,
  buildDetRandomEcho,
  buildDoubleSink,
  buildEnvelopeScribbler,
  buildFanOut,
  buildForgedHandleRead,
  buildForgedHandleRespond,
  buildGuest,
  buildHandleInfo,
  buildInfiniteLoop,
  buildInspectableHandleRespond,
  buildLeakProbe,
  buildMemoryGrow,
  buildMemoryGrowLoop,
  buildMinimalGuest,
  buildMutualRecursion,
  buildReqMetaInto,
  buildRespondError,
  buildSealedHandleRead,
  buildSequentialCalls,
  buildTransform,
  buildUpstreamEnvelopeAt,
  buildZeroUpstreamResponder,
  op,
} from '../src/wasm/test-wasm-builder.js';
import { WasmReader, WasmValidationError, validateWasmModule, type WasmValidationReason } from '../src/wasm/validator.js';

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const BACKENDS: readonly SandboxBackend[] = ['worker', 'in-process'];
const MODEL = 'claude-opus-4-6';
const ANSWER = 'The refund window is "30 days" \\ no exceptions.\nÜber-clear \u{1F600}.';
const ANTHROPIC_BODY = JSON.stringify({
  id: 'msg_01',
  type: 'message',
  role: 'assistant',
  model: MODEL,
  content: [{ type: 'text', text: ANSWER }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 21, output_tokens: 17 },
});

interface UpstreamCall {
  kind: 'sealed' | 'stream' | 'inspectable';
  profileId: number;
  envMode: EnvModeInt;
  env: Uint8Array;
}

interface HostScript {
  sealed?: (call: UpstreamCall, index: number) => SealedCallOutcome | Promise<SealedCallOutcome>;
  stream?: (call: UpstreamCall) => StreamOutcome | Promise<StreamOutcome>;
  inspectable?: (call: UpstreamCall) => InspectableCallOutcome | Promise<InspectableCallOutcome>;
  overrides?: Partial<HostAbiCallbacks>;
}

const exchange = (httpStatus = 200, streamCompletedCleanly = true) =>
  ({ ok: true, httpStatus, streamCompletedCleanly, servedModel: MODEL }) as const;

/** Records everything a guest asks for; answers with clean 200s by default. */
function scriptedHost(script: HostScript = {}) {
  const upstream: UpstreamCall[] = [];
  const responses: Array<
    | { via: 'handle'; handle: HostHandle }
    | { via: 'transform'; handle: HostHandle; opId: number; meta: string }
    | { via: 'bytes'; status: number; headers: string; body: Buffer }
    | { via: 'error'; httpStatus: number; code: number }
  > = [];
  const track = (kind: UpstreamCall['kind'], profileId: number, env: Uint8Array, envMode: EnvModeInt) => {
    const call = { kind, profileId, env, envMode };
    upstream.push(call);
    return call;
  };
  const callbacks: HostAbiCallbacks = {
    callUpstreamSealed: (p, e, m) => {
      const call = track('sealed', p, e, m);
      return script.sealed?.(call, upstream.length - 1) ?? exchange();
    },
    streamUpstreamToBuyer: (p, e, m) => {
      const call = track('stream', p, e, m);
      return script.stream?.(call) ?? exchange();
    },
    callUpstreamInspectable: (p, e, m) => {
      const call = track('inspectable', p, e, m);
      return script.inspectable?.(call) ?? { ...exchange(), body: Buffer.from(ANTHROPIC_BODY) };
    },
    respondFromHandle: (handle) => { responses.push({ via: 'handle', handle }); return 0; },
    respondTransformHandle: (handle, opId, meta) => {
      responses.push({ via: 'transform', handle, opId, meta: Buffer.from(meta).toString() });
      return 0;
    },
    respondBytes: (status, headers, body) => {
      responses.push({ via: 'bytes', status, headers: Buffer.from(headers).toString(), body: Buffer.from(body) });
      return 0;
    },
    respondError: (httpStatus, code) => { responses.push({ via: 'error', httpStatus, code }); },
    ...script.overrides,
  };
  const envelope = (index: number): Record<string, unknown> => parseJsonBytesStrict(upstream[index]!.env);
  return { callbacks, upstream, responses, envelope };
}

const guestWasm = (name: string): Uint8Array =>
  readFileSync(fileURLToPath(new URL(`../guests/dist/${name}.wasm`, import.meta.url)));

function sandboxFor(
  bytes: Uint8Array,
  mode: ExecutionMode = 'mode_b_private_transformed',
  options: WasmSandboxOptions & { maxFuel?: bigint } = {},
): WasmSandbox {
  const { maxFuel = MODE_CAPABILITIES[mode].maxFuel, ...rest } = options;
  return WasmSandbox.fromRawWasm(bytes, { executionMode: mode }, maxFuel, rest);
}

const meta = (fields: Record<string, unknown> = {}): string => canonicalJcs({ model: MODEL, stream: false, ...fields });

const run = (sandbox: WasmSandbox, callbacks: HostAbiCallbacks, request: Partial<SandboxRequest> = {}) =>
  sandbox.run({ reqMeta: meta(), callbacks, ...request });

async function expectTrap(promise: Promise<unknown>, code: WasmSandboxErrorCode): Promise<WasmSandboxError> {
  const error = await promise.then(
    (value) => { throw new Error(`expected ${code}, but the run resolved: ${JSON.stringify(value, (_k, v: unknown) => typeof v === 'bigint' ? String(v) : v)}`); },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(WasmSandboxError);
  expect((error as WasmSandboxError).code).toBe(code);
  return error as WasmSandboxError;
}

function expectRejected(build: () => unknown, reason: WasmValidationReason): void {
  let error: unknown;
  try { build(); } catch (e) { error = e; }
  expect(error).toBeInstanceOf(WasmValidationError);
  expect((error as WasmValidationError).reason).toBe(reason);
}

// ---------------------------------------------------------------------------
// ABI table
// ---------------------------------------------------------------------------

describe('antseed_rt ABI table', () => {
  it('matches SPEC 5.2 signatures and modes', () => {
    const all = ['mode_a_open_reseller', 'mode_a_open_logic', 'mode_b_private_verbatim', 'mode_b_private_transformed'];
    const notReseller = all.slice(1);
    const inspecting = ['mode_a_open_logic', 'mode_b_private_transformed'];
    const spec: Array<[string, number, boolean, string[]]> = [
      ['req_meta', 2, false, all],
      ['req_body_read', 3, false, all],
      ['asset_read', 4, false, notReseller],
      ['det_random', 2, false, all],
      ['upstream_call_sealed', 4, true, all],
      ['upstream_stream_to_buyer', 4, true, all],
      ['upstream_handle_info', 3, false, all],
      ['upstream_call_inspectable', 4, true, inspecting],
      ['upstream_read_body', 4, false, inspecting],
      ['respond_from_handle', 1, false, all],
      ['respond_transform_handle', 4, false, notReseller],
      ['respond_bytes', 5, false, inspecting],
      ['respond_error', 2, false, all],
    ];
    expect([...ANTSEED_RT_IMPORTS.values()].map((s) => [s.name, s.params.length, s.async, [...s.allowedModes]])).toEqual(spec);
    for (const s of ANTSEED_RT_IMPORTS.values()) {
      expect(new Set([...s.params, ...s.results])).toEqual(new Set(['i32']));
      expect(s.results).toHaveLength(1);
    }
  });
});

// ---------------------------------------------------------------------------
// Compiled Zig guests
// ---------------------------------------------------------------------------

const GUESTS = [
  { name: 'mode_a_reseller', mode: 'mode_a_open_reseller', maxPages: 1024 },
  { name: 'mode_a_router', mode: 'mode_a_open_logic', maxPages: 1024 },
  { name: 'mode_b_private_agent', mode: 'mode_b_private_verbatim', maxPages: 256 },
  { name: 'mode_b_host_transform', mode: 'mode_b_private_verbatim', maxPages: 256 },
  { name: 'mode_b_private_synth', mode: 'mode_b_private_transformed', maxPages: 256 },
] as const;

describe('compiled Zig guests', () => {
  it.each(GUESTS)('$name validates for its mode and survives instrumentation', ({ name, mode, maxPages }) => {
    const raw = guestWasm(name);
    const { validated, instrumentedBytes } = validateAndInstrumentWasm(raw, { executionMode: mode }, 100_000_000n);
    expect(validated.sha256).toBe(sha256Hex(raw));
    expect(validated.memory).toEqual({ initial: 2, max: maxPages });
    expect(validated.exportCount).toBe(2);
    expect(validated.imports.every((i) => allowedImportsForMode(mode).includes(i))).toBe(true);
    expect(wasmApi.validate(instrumentedBytes)).toBe(true);
  });

  it('Mode A guests are refused under the smaller Mode B memory cap', () => {
    expectRejected(
      () => validateWasmModule(guestWasm('mode_a_reseller'), { executionMode: 'mode_b_private_verbatim' }),
      'MEMORY_TOO_LARGE',
    );
  });
});

describe.each(BACKENDS)('Zig guest behaviour (%s)', (sandboxBackend) => {
  const guest = (name: (typeof GUESTS)[number]['name']): WasmSandbox =>
    sandboxFor(guestWasm(name), GUESTS.find((g) => g.name === name)!.mode, { sandboxBackend });

  describe('mode_a_reseller', () => {
    it('forwards a buffered request and returns the sealed handle', async () => {
      const host = scriptedHost();
      const result = await run(guest('mode_a_reseller'), host.callbacks);
      expect(result).toMatchObject({
        returnCode: 0, sinkState: 'COMMITTED', outputDisposition: 'verbatim_upstream_passthrough',
        respondedCallIndex: 0, upstreamCalls: 1,
      });
      expect(result.fuelConsumed).toBeGreaterThan(0n);
      expect(Buffer.from(host.upstream[0]!.env).toString()).toBe(`{"upstreamId":"anthropic","targetModel":"${MODEL}"}`);
      expect(host.upstream[0]).toMatchObject({ kind: 'sealed', profileId: 0, envMode: 0 });
      expect(host.responses).toEqual([{ via: 'handle', handle: expect.objectContaining({ id: 1, kind: 'sealed' }) }]);
    });

    it('streams when asked to and honours upstreamId', async () => {
      const host = scriptedHost();
      const result = await run(guest('mode_a_reseller'), host.callbacks, {
        reqMeta: meta({ stream: true, upstreamId: 'openai', model: 'gpt-"quoted"\\' }),
      });
      expect(result).toMatchObject({ returnCode: 0, sinkState: 'COMMITTED', outputDisposition: 'verbatim_upstream_passthrough' });
      expect(host.upstream.map((c) => c.kind)).toEqual(['stream']);
      expect(host.envelope(0)).toEqual({ upstreamId: 'openai', targetModel: 'gpt-"quoted"\\' });
    });

    it.each([429, 503])('retries once after HTTP %i', async (status) => {
      const host = scriptedHost({ sealed: (_c, i) => exchange(i === 0 ? status : 200) });
      const result = await run(guest('mode_a_reseller'), host.callbacks);
      expect(result).toMatchObject({ respondedCallIndex: 1, upstreamCalls: 2 });
      expect(host.responses).toHaveLength(1);
    });

    it.each([
      ['two 503s', () => exchange(503), 2],
      ['HTTP 400', () => exchange(400), 1],
      ['a TLS failure', () => ({ ok: false, errno: ABI_ERR.ERR_UPSTREAM_TLS }) as const, 1],
      ['a truncated 200', () => exchange(200, false), 1],
    ])('answers 502 UPSTREAM_ERROR after %s', async (_name, sealed, attempts) => {
      const host = scriptedHost({ sealed });
      const result = await run(guest('mode_a_reseller'), host.callbacks);
      expect(result).toMatchObject({ returnCode: 0, outputDisposition: 'error_sanitized', upstreamCalls: attempts });
      expect(host.responses).toEqual([{ via: 'error', httpStatus: 502, code: 2 }]);
    });

    it('does not touch the sink after a stream failed midway', async () => {
      const host = scriptedHost({ stream: () => ({ ok: false, errno: ABI_ERR.ERR_STREAM_ABORTED }) });
      const result = await run(guest('mode_a_reseller'), host.callbacks, { reqMeta: meta({ stream: true }) });
      expect(result).toMatchObject({ returnCode: 0, sinkState: 'ABORTED', outputDisposition: 'error_sanitized' });
      expect(host.responses).toEqual([]);
    });

    it('answers 502 when the stream is refused before the sink locks', async () => {
      const host = scriptedHost({ overrides: { precheckEnvelope: () => ABI_ERR.ERR_ENVELOPE_VIOLATION } });
      const result = await run(guest('mode_a_reseller'), host.callbacks, { reqMeta: meta({ stream: true }) });
      expect(result).toMatchObject({ sinkState: 'COMMITTED', outputDisposition: 'error_sanitized', upstreamCalls: 0 });
      expect(host.responses).toEqual([{ via: 'error', httpStatus: 502, code: 2 }]);
    });

    it.each([
      String.raw`{"\u006dodel":"m-1","stream":false}`,
      String.raw`{"mo\u0064el":"m-1","stream":false}`,
      String.raw`{"\u006D\u006F\u0064\u0065\u006C":"m-1","\u0073tream":false}`,
    ])('LOW-03 reads escaped keys as the host parser does: %s', async (reqMeta) => {
      expect(parseJsonStrict<{ model: string }>(reqMeta).model).toBe('m-1');
      const host = scriptedHost();
      await run(guest('mode_a_reseller'), host.callbacks, { reqMeta });
      expect(host.envelope(0)).toEqual({ upstreamId: 'anthropic', targetModel: 'm-1' });
    });

    it.each([
      ['a longer key', String.raw`{"\u006dodel2":"m-1"}`],
      ['a shorter key', String.raw`{"\u006dode":"m-1"}`],
      ['every short escape', String.raw`{"\"":1,"\\":1,"\/":1,"\b":1,"\f":1,"\n":1,"\r":1,"\t":1,"mode\nl":"m-1"}`],
      ['a surrogate pair', String.raw`{"\ud83d\ude00model":"m-1"}`],
      ['a lone surrogate', String.raw`{"\ud83dmodel":"m-1"}`],
      ['a cut-off escape', String.raw`{"model\u00":"m-1"}`],
      ['an escaped backslash before u', String.raw`{"\\u006dodel":"m-1"}`],
    ])('LOW-03 does not take %s for "model"', async (_name, reqMeta) => {
      const host = scriptedHost();
      await run(guest('mode_a_reseller'), host.callbacks, { reqMeta });
      expect(host.upstream).toEqual([]);
      expect(host.responses).toEqual([{ via: 'error', httpStatus: 400, code: 4 }]);
    });

    it('answers 400 for metadata without a model', async () => {
      const host = scriptedHost();
      await run(guest('mode_a_reseller'), host.callbacks, { reqMeta: '{"nested":{"model":"decoy"},"stream":false}' });
      expect(host.upstream).toEqual([]);
      expect(host.responses).toEqual([{ via: 'error', httpStatus: 400, code: 4 }]);
    });
  });

  describe('mode_a_router', () => {
    it('stays on the primary when it answers 200', async () => {
      const host = scriptedHost();
      const result = await run(guest('mode_a_router'), host.callbacks);
      expect(result).toMatchObject({ outputDisposition: 'verbatim_handle', respondedCallIndex: 0, upstreamCalls: 1 });
    });

    it.each([
      ['HTTP 503', () => exchange(503)],
      ['HTTP 429', () => exchange(429)],
      ['a TLS failure', () => ({ ok: false, errno: ABI_ERR.ERR_UPSTREAM_TLS }) as const],
    ])('fails over to profile 1 after %s', async (_name, first) => {
      const host = scriptedHost({ sealed: (_c, i) => (i === 0 ? first() : exchange()) });
      const result = await run(guest('mode_a_router'), host.callbacks, { reqMeta: meta({ fallbackModel: 'gpt-5.5' }) });
      expect(result).toMatchObject({ outputDisposition: 'verbatim_handle', respondedCallIndex: 1, upstreamCalls: 2 });
      expect(host.upstream.map((c) => c.profileId)).toEqual([0, 1]);
      expect(host.envelope(0)).toEqual({ upstreamId: 'anthropic', targetModel: MODEL });
      expect(host.envelope(1)).toEqual({ upstreamId: 'openai', targetModel: 'gpt-5.5' });
    });

    it('answers 503 when both upstreams fail', async () => {
      const host = scriptedHost({ sealed: () => exchange(500) });
      const result = await run(guest('mode_a_router'), host.callbacks);
      expect(result.outputDisposition).toBe('error_sanitized');
      expect(host.responses).toEqual([{ via: 'error', httpStatus: 503, code: 2 }]);
    });
  });

  describe('mode_b_private_agent', () => {
    const kb = 'Policy "A": refunds\n\tin 30 days \\ \u0001 — ünïcode \u{1F512}';

    it('injects the sealed knowledge base as a PREFIX_AUGMENT envelope', async () => {
      const host = scriptedHost();
      const result = await run(guest('mode_b_private_agent'), host.callbacks, {
        readonlyAssets: { 0: kb, 1: 'You are "Acme" support.' },
      });
      expect(result).toMatchObject({ returnCode: 0, outputDisposition: 'verbatim_handle' });
      expect(host.upstream[0]).toMatchObject({ kind: 'sealed', envMode: 1 });
      expect(host.envelope(0)).toEqual({
        upstreamId: 'anthropic',
        targetModel: MODEL,
        systemPrefix: 'You are "Acme" support.',
        ragBlocks: [{ source: 'sealed_kb', content: kb }],
      });
    });

    it('streams with the same envelope and falls back to its default prefix', async () => {
      const host = scriptedHost();
      const result = await run(guest('mode_b_private_agent'), host.callbacks, {
        reqMeta: meta({ stream: true }), readonlyAssets: { 0: kb },
      });
      expect(result).toMatchObject({ sinkState: 'COMMITTED', outputDisposition: 'verbatim_handle' });
      expect(host.upstream[0]).toMatchObject({ kind: 'stream', envMode: 1 });
      expect(host.envelope(0)['systemPrefix']).toMatch(/knowledge base/);
    });

    it('works without any asset', async () => {
      const host = scriptedHost();
      await run(guest('mode_b_private_agent'), host.callbacks);
      expect(host.envelope(0)).not.toHaveProperty('ragBlocks');
    });

    it('cuts an oversized asset at a UTF-8 boundary', async () => {
      const host = scriptedHost();
      await run(guest('mode_b_private_agent'), host.callbacks, { readonlyAssets: { 0: '€'.repeat(20_000) } });
      const [block] = host.envelope(0)['ragBlocks'] as Array<{ content: string }>;
      expect(block!.content).toBe('€'.repeat(Math.floor(32_768 / 3)));
    });

    it('retries once on 503', async () => {
      const host = scriptedHost({ sealed: (_c, i) => exchange(i === 0 ? 503 : 200) });
      expect(await run(guest('mode_b_private_agent'), host.callbacks)).toMatchObject({ respondedCallIndex: 1, upstreamCalls: 2 });
    });
  });

  describe('mode_b_host_transform', () => {
    const WRAP_META = {
      schemaVersion: 1,
      routeClass: 'balanced',
      guardrailVerdict: 'pass',
      confidenceBps: 9200,
      citations: [{ docId: 'kb/policy-v1', chunkIndex: 0, scoreBps: 9500 }],
    };

    it.each([
      ['defaults to envelope-wrap-v1', {}, {}, 1],
      ['takes op 1 from asset 1', {}, { 1: '1' }, 1],
      ['takes op 2 from asset 1', {}, { 1: '2' }, 2],
      ['ignores a transformOp in the request without asset 1', { transformOp: 2 }, {}, 1],
      ['ignores a transformOp in the request with asset 1', { transformOp: 1 }, { 1: '2' }, 2],
    ])('%s', async (_name, fields, assets, opId) => {
      const host = scriptedHost();
      const result = await run(guest('mode_b_host_transform'), host.callbacks, {
        reqMeta: meta(fields), readonlyAssets: { 0: 'kb text', ...assets },
      });
      expect(result).toMatchObject({ returnCode: 0, outputDisposition: 'host_audited_transform', respondedCallIndex: 0 });
      expect(host.envelope(0)).toEqual({
        upstreamId: 'anthropic', targetModel: MODEL, ragBlocks: [{ source: 'sealed_kb', content: 'kb text' }],
      });
      const [response] = host.responses;
      if (response?.via !== 'transform') throw new Error('expected a transform response');
      expect(response.opId).toBe(opId);
      if (opId === 2) expect(response.meta).toBe('');
      else expect(parseJsonStrict(response.meta)).toEqual(WRAP_META);
    });
  });

  describe('mode_b_private_synth', () => {
    it.each([
      ['Anthropic messages', ANTHROPIC_BODY, (d: any) => d.content[0].text],
      ['OpenAI chat', JSON.stringify({
        id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: ANSWER } }], usage: { prompt_tokens: 3 },
      }), (d: any) => d.choices[0].message.content],
      ['OpenAI responses', JSON.stringify({
        id: 'r1', output: [
          { type: 'reasoning', summary: [] },
          { type: 'message', content: [{ type: 'output_text', text: ANSWER, annotations: [] }] },
        ],
      }), (d: any) => d.output[0].content[0].text],
      ['a body with escaped keys', String.raw`{"\u0063ontent":[{"t\u0079pe":"te\u0078t","tex\u0074":${JSON.stringify(ANSWER)}}]}`,
        (d: any) => d.content[0].text],
    ])('keeps the text of %s intact', async (_name, body, textOf) => {
      const host = scriptedHost({ inspectable: () => ({ ...exchange(), body: Buffer.from(body) }) });
      const result = await run(guest('mode_b_private_synth'), host.callbacks);
      expect(result).toMatchObject({ returnCode: 0, outputDisposition: 'wasm_synthesized' });
      const [response] = host.responses;
      if (response?.via !== 'bytes') throw new Error('expected a bytes response');
      expect(response).toMatchObject({ status: 200, headers: '{"content-type":"application/json"}' });
      const document = parseJsonBytesStrict<Record<string, unknown>>(response.body);
      expect(textOf(document)).toBe(ANSWER);
      expect(document['providerAnnotation']).toBe('private-agent-v1');
      expect(document['usage']).toEqual((JSON.parse(body) as { usage?: unknown }).usage);
    });

    it('fits its largest accepted body into the Mode B fuel budget', async () => {
      const text = 'long answer '.repeat(43_600);
      const host = scriptedHost({
        inspectable: () => ({ ...exchange(), body: Buffer.from(JSON.stringify({ content: [{ type: 'text', text }] })) }),
      });
      await run(guest('mode_b_private_synth'), host.callbacks);
      const [response] = host.responses;
      if (response?.via !== 'bytes') throw new Error('expected a bytes response');
      expect(parseJsonBytesStrict<any>(response.body).content[0].text).toBe(text);
    });

    it.each([
      ['HTTP 500', { ...exchange(500), body: new Uint8Array(0) }],
      ['a body above its size limit', { ...exchange(), body: Buffer.from(JSON.stringify({ content: [{ type: 'text', text: 'x'.repeat(512 * 1024) }] })) }],
      ['an unknown body', { ...exchange(), body: Buffer.from('{"foo":1}') }],
      ['a body that is not JSON', { ...exchange(), body: Buffer.from('{"content":[{"type":"text","te') }],
    ])('answers 502 for %s', async (_name, outcome) => {
      const host = scriptedHost({ inspectable: () => outcome });
      await run(guest('mode_b_private_synth'), host.callbacks);
      expect(host.responses).toEqual([{ via: 'error', httpStatus: 502, code: 2 }]);
    });
  });
});

// ---------------------------------------------------------------------------
// Static validator
// ---------------------------------------------------------------------------

describe('static validator', () => {
  it.each(STATIC_ATTACKS)('$id rejects $title', ({ mode, reason, build, engineAlsoRejects }) => {
    const bytes = build();
    // Shows that the module is well formed and only our policy stands in its way.
    expect(wasmApi.validate(bytes)).toBe(!engineAlsoRejects);
    expectRejected(() => validateWasmModule(bytes, { executionMode: mode }), reason);
  });

  const check = (bytes: Uint8Array, mode: ExecutionMode = 'mode_b_private_transformed') =>
    validateWasmModule(bytes, { executionMode: mode });

  it('accepts a minimal module and drops custom sections when instrumenting', () => {
    const bytes = buildMinimalGuest((b) => { b.custom('producers', [1, 2, 3]); });
    const { instrumentedBytes } = instrumentWasmFuel(check(bytes), 1_000n);
    expect(Buffer.from(bytes).includes('producers')).toBe(true);
    expect(Buffer.from(instrumentedBytes).includes('producers')).toBe(false);
  });

  it('rejects every opcode outside the allowlist', () => {
    const allowed = (o: number): boolean =>
      o <= 0x05 || (o >= 0x0b && o <= 0x11) || o === 0x1a || o === 0x1b ||
      (o >= 0x20 && o <= 0x24) || (o >= 0x28 && o <= 0xc4);
    for (let opcode = 0; opcode <= 0xff; opcode++) {
      const bytes = buildGuest({ code: () => [op.unreachable, opcode, new Array<number>(16).fill(0)] });
      let reason: string | undefined;
      try { check(bytes); } catch (e) { reason = (e as WasmValidationError).reason; }
      expect(reason === 'FORBIDDEN_OPCODE', `opcode 0x${opcode.toString(16)} -> ${reason}`).toBe(!allowed(opcode));
    }
  });

  it('enforces module size per mode and lets the policy only tighten limits', () => {
    const big = buildMinimalGuest((b) => { b.custom('pad', new Array<number>(2 * 1024 * 1024).fill(0)); });
    expectRejected(() => check(big), 'MODULE_TOO_LARGE');
    expect(() => check(big, 'mode_a_open_logic')).not.toThrow();
    const small = buildMinimalGuest();
    expectRejected(() => validateWasmModule(small, { executionMode: 'mode_a_open_logic', maxWasmBytes: 10 }), 'MODULE_TOO_LARGE');
    expectRejected(() => validateWasmModule(small, { executionMode: 'mode_a_open_logic', maxMemoryPages: 1 }), 'MEMORY_TOO_LARGE');
    const wide = buildMinimalGuest((b) => { b.memoryLimits([0x01, 0x01, ...encodeU32(257)]); });
    expectRejected(
      () => validateWasmModule(wide, { executionMode: 'mode_b_private_verbatim', maxMemoryPages: 1024 }), 'MEMORY_TOO_LARGE');
  });

  it('rejects bad headers, truncation and trailing bytes', () => {
    const good = buildMinimalGuest();
    expectRejected(() => check(new Uint8Array(0)), 'BAD_HEADER');
    expectRejected(() => check(Uint8Array.from([0, 0x61, 0x73, 0x6d, 2, 0, 0, 0])), 'BAD_HEADER');
    for (let length = 8; length < good.length; length++) {
      expect(() => check(good.subarray(0, length)), `prefix of ${length} bytes`).toThrow(WasmValidationError);
    }
    expect(() => check(Uint8Array.from([...good, 0x01]))).toThrow(WasmValidationError);
    expectRejected(() => check(buildMinimalGuest((b) => { b.rawSection(5, [0x01, 0x01, 0x01, 0x02, 0x00]); })), 'MALFORMED');
  });

  it('rejects duplicate and out-of-order sections', () => {
    const memory = [0x05, 0x04, 0x01, 0x01, 0x01, 0x02];
    expectRejected(() => check(Uint8Array.from([...buildMinimalGuest(), ...memory])), 'SECTION_ORDER');
  });

  it('bounds locals across groups and parameters', () => {
    const withLocals = (...groups: Array<readonly [number, number]>) =>
      () => check(buildGuest({ locals: groups, code: () => [op.i32Const(0)] }));
    expect(withLocals([128, T.i32], [128, T.i64])).not.toThrow();
    expectRejected(withLocals([128, T.i32], [129, T.i64]), 'TOO_MANY_LOCALS');
    expectRejected(() => check(buildMinimalGuest((b) => {
      b.func({ params: [T.i32], locals: [[256, T.i32]], code: [] });
    })), 'TOO_MANY_LOCALS');
  });

  it('enforces function, global and segment counts', () => {
    const many = (count: number, add: (b: WasmModuleBuilder) => void) =>
      () => check(buildMinimalGuest((b) => { for (let i = 0; i < count; i++) add(b); }));
    expect(many(4095, (b) => b.func({ code: [] }))).not.toThrow();
    expectRejected(many(4096, (b) => b.func({ code: [] })), 'TOO_MANY_FUNCTIONS');
    expect(many(256, (b) => b.global(T.i32, true, op.i32Const(0)))).not.toThrow();
    expectRejected(many(257, (b) => b.global(T.i32, true, op.i32Const(0))), 'BAD_GLOBAL');
    expect(many(64, (b) => b.dataAt(0, 'x'))).not.toThrow();
    expectRejected(many(65, (b) => b.dataAt(0, 'x')), 'BAD_DATA_SEGMENT');
    const element = (b: WasmModuleBuilder): void => { b.tableLimits([0x00, 0x01]).elementRaw([0x00, 0x41, 0x00, 0x0b, 0x00]); };
    expect(many(64, element)).not.toThrow();
    expectRejected(many(65, element), 'BAD_ELEMENT_SEGMENT');
  });

  it('rejects segments outside the initial memory or table', () => {
    expectRejected(() => check(buildMinimalGuest((b) => { b.dataAt(65535, 'xy'); })), 'BAD_DATA_SEGMENT');
    expectRejected(() => check(buildMinimalGuest((b) => { b.dataAt(-1, 'x'); })), 'BAD_DATA_SEGMENT');
    expectRejected(() => check(buildMinimalGuest((b) => {
      b.tableLimits([0x00, 0x01]).elementRaw([0x00, 0x41, 0x01, 0x0b, 0x01, 0x00]);
    })), 'BAD_ELEMENT_SEGMENT');
  });

  it('allows only plain constant initialisers', () => {
    expectRejected(() => check(buildMinimalGuest((b) => { b.global(T.i32, false, op.globalGet(0)); })), 'BAD_CONST_EXPR');
    expectRejected(() => check(buildMinimalGuest((b) => {
      b.global(T.i32, false, [...op.i32Const(1), ...op.i32Const(1), ...op.i32Add]);
    })), 'BAD_CONST_EXPR');
  });

  it('requires exactly the two guest exports with the right types', () => {
    const module = (add: (b: WasmModuleBuilder, entry: number) => void, results: readonly number[] = [T.i32]) => {
      const b = new WasmModuleBuilder();
      add(b, b.func({ results, code: results.length ? [op.i32Const(0)] : [] }));
      return () => check(b.build());
    };
    expectRejected(module((b) => { b.export('memory', 2, 0); }), 'MISSING_EXPORT');
    expectRejected(module((b, e) => { b.export('antseed_handle_request', 0, e); }), 'MISSING_EXPORT');
    const both = (b: WasmModuleBuilder, e: number): void => { b.export('memory', 2, 0).export('antseed_handle_request', 0, e); };
    expect(module(both)).not.toThrow();
    expectRejected(module(both, []), 'BAD_EXPORT');
    expectRejected(module((b, e) => { both(b, e); b.export('memory', 2, 0); }), 'BAD_EXPORT');
    expectRejected(module((b, e) => { both(b, e); b.export('antseed_alloc', 0, e); }), 'BAD_EXPORT');
    expectRejected(module((b, e) => { b.export('memory', 0, e).export('antseed_handle_request', 0, e); }), 'BAD_EXPORT');
  });

  it('counts br_table targets as instructions', () => {
    const bytes = buildGuest({
      code: () => [op.i32Const(0), op.i32Const(0), op.brTable(new Array<number>(250_000).fill(0), 0)],
    });
    expectRejected(() => check(bytes), 'TOO_MANY_INSTRUCTIONS');
  });

  it('leaves operand typing to the engine', () => {
    expectRejected(() => check(buildGuest({ code: () => [op.i64Const(0n)] })), 'ENGINE_REJECTED');
  });

  it('is unaffected by later changes to the caller\'s bytes', () => {
    const bytes = buildMinimalGuest();
    const validated = check(bytes);
    bytes.fill(0);
    expect(() => instrumentWasmFuel(validated, 1_000n)).not.toThrow();
  });
});

describe('LEB128', () => {
  const reader = (...bytes: number[]): WasmReader => new WasmReader(Uint8Array.from(bytes));

  it('round-trips boundary values', () => {
    for (const v of [0, 1, 127, 128, 16383, 16384, 2 ** 31, 2 ** 32 - 1]) expect(reader(...encodeU32(v)).u32()).toBe(v);
    for (const v of [0n, 63n, 64n, -64n, -65n, 2n ** 63n - 1n, -(2n ** 63n)]) expect(reader(...encodeS64(v)).s64()).toBe(v);
    for (const v of [0, -1, 2 ** 31 - 1, -(2 ** 31)]) expect(reader(...encodeS64(BigInt(v))).s32()).toBe(v);
  });

  it('accepts the linker\'s five-byte padding but nothing longer', () => {
    expect(reader(0x81, 0x80, 0x80, 0x80, 0x00).u32()).toBe(1);
    expectRejected(() => reader(0x81, 0x80, 0x80, 0x80, 0x80, 0x00).u32(), 'BAD_LEB128');
    expectRejected(() => reader(0x81, 0x80, 0x80, 0x80, 0x80, 0x00).s32(), 'BAD_LEB128');
    expectRejected(() => reader(...new Array<number>(10).fill(0x80), 0x00).s64(), 'BAD_LEB128');
  });

  it('rejects unused bits and truncation', () => {
    expectRejected(() => reader(0xff, 0xff, 0xff, 0xff, 0x1f).u32(), 'BAD_LEB128');
    expectRejected(() => reader(0xff, 0xff, 0xff, 0xff, 0x4f).s32(), 'BAD_LEB128');
    expectRejected(() => reader(...new Array<number>(9).fill(0xff), 0x01).s64(), 'BAD_LEB128');
    expectRejected(() => reader(0x80).u32(), 'BAD_LEB128');
  });
});

// ---------------------------------------------------------------------------
// Fuel rewriter
// ---------------------------------------------------------------------------

describe('fuel rewriter', () => {
  const fuelOf = async (bytes: Uint8Array): Promise<bigint> =>
    (await run(sandboxFor(bytes, 'mode_b_private_transformed', { sandboxBackend: 'in-process' }), scriptedHost().callbacks)).fuelConsumed;

  /** The untouched module, run directly by the engine. */
  const runRaw = (bytes: Uint8Array): number => {
    const instance = new wasmApi.Instance(new wasmApi.Module(bytes), {});
    return (instance.exports['antseed_handle_request'] as () => number)();
  };

  it('preserves br, br_if and br_table depths', async () => {
    const bytes = buildControlFlow();
    expect(runRaw(bytes)).toBe(CONTROL_FLOW_RESULT);
    const result = await run(sandboxFor(bytes, undefined, { sandboxBackend: 'in-process' }), scriptedHost().callbacks);
    expect(result.returnCode).toBe(CONTROL_FLOW_RESULT);
  });

  it('charges a straight line by instruction count, deterministically', async () => {
    expect(await fuelOf(buildMinimalGuest())).toBe(2n); // i32.const, end
    const nops = (n: number) => buildGuest({ code: () => [new Array<number>(n).fill(0x01), op.i32Const(0)] });
    expect(await fuelOf(nops(100))).toBe(102n);
    expect(await fuelOf(nops(100))).toBe(102n);
  });

  it('charges exactly 10,000 extra per memory.grow', async () => {
    const difference = (await fuelOf(buildMemoryGrow(true))) - (await fuelOf(buildMemoryGrow(false)));
    expect(difference).toBe(BigInt(MEMORY_GROW_FUEL));
  });

  it('runs out of fuel on repeated memory.grow', async () => {
    const at = (maxFuel: bigint) => run(
      sandboxFor(buildMemoryGrowLoop(20), undefined, { sandboxBackend: 'in-process', maxFuel }), scriptedHost().callbacks);
    await expect(at(201_000n)).resolves.toMatchObject({ returnCode: 0 });
    await expectTrap(at(199_000n), 'OUT_OF_FUEL');
  });

  it('traps exactly one unit below the required fuel', async () => {
    const at = (maxFuel: bigint) =>
      run(sandboxFor(buildMinimalGuest(), undefined, { sandboxBackend: 'in-process', maxFuel }), scriptedHost().callbacks);
    await expect(at(2n)).resolves.toMatchObject({ fuelConsumed: 2n });
    expect((await expectTrap(at(1n), 'OUT_OF_FUEL')).fuelConsumed).toBe(1n);
  });

  it.each(['br', 'br_if', 'br_table', 'return', 'fallthrough'] as const)(
    'restores the call depth when a function leaves through %s', async (exit) => {
      const result = await run(
        sandboxFor(buildSequentialCalls(exit, 1_000), undefined, { sandboxBackend: 'in-process' }), scriptedHost().callbacks);
      expect(result.returnCode).toBe(0);
    });

  it('refuses fuel limits outside the mode\'s range', () => {
    const validated = validateWasmModule(buildMinimalGuest(), { executionMode: 'mode_b_private_verbatim' });
    for (const fuel of [0n, -1n, 100_000_001n]) expect(() => instrumentWasmFuel(validated, fuel)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Runtime traps and isolation, on both backends
// ---------------------------------------------------------------------------

describe.each(BACKENDS)('runtime containment (%s)', (sandboxBackend) => {
  const attack = (bytes: Uint8Array, mode?: ExecutionMode, options: WasmSandboxOptions & { maxFuel?: bigint } = {}) =>
    sandboxFor(bytes, mode, { sandboxBackend, ...options });

  it('RT-06 traps respond_bytes without an upstream call', async () => {
    const host = scriptedHost();
    await expectTrap(run(attack(buildZeroUpstreamResponder()), host.callbacks), 'ZERO_UPSTREAM_SYNTHESIS');
    expect(host.responses).toEqual([]);
  });

  it('RT-12 shows a second buyer only zeros in memory and globals', async () => {
    const sandbox = attack(buildLeakProbe());
    const secret = 'BUYER-A-SECRET-PROMPT-0123456789';
    const probe = async (reqBody: string) => {
      const host = scriptedHost();
      const { returnCode } = await run(sandbox, host.callbacks, { reqBody });
      const [response] = host.responses;
      if (response?.via !== 'bytes') throw new Error('expected a bytes response');
      return { returnCode, seen: response.body };
    };
    const buyerA = await probe(secret);
    expect(buyerA.returnCode).toBe(Buffer.from(secret).readInt32LE(0)); // the secret really was stored
    const buyerB = await probe('B');
    expect(buyerB.seen).toEqual(Buffer.alloc(LEAK_PROBE_BYTES));
  });

  describe('RT-15', () => {
    it.each([
      ['req_meta(ptr=-8, len=16)', buildReqMetaInto(-8, 16)],
      ['req_meta past the end', buildReqMetaInto(65536 - 8, 16)],
      ['req_meta with a negative length', buildReqMetaInto(0, -1)],
      ['an envelope at ptr=-8, len=16', buildUpstreamEnvelopeAt(-8, 16)],
      ['an envelope past the end', buildUpstreamEnvelopeAt(65530, 16)],
    ])('traps %s', async (_name, bytes) => {
      const host = scriptedHost();
      await expectTrap(run(attack(bytes), host.callbacks), 'OUT_OF_BOUNDS_SLICE');
      expect(host.upstream).toEqual([]);
    });

    it('traps upstream_read_body on a sealed handle', async () => {
      await expectTrap(run(attack(buildSealedHandleRead()), scriptedHost().callbacks), 'SEALED_HANDLE_READ_FORBIDDEN');
    });

    it('traps forged and mislabelled handles', async () => {
      const { callbacks, responses } = scriptedHost();
      await expectTrap(run(attack(buildForgedHandleRead()), callbacks), 'INVALID_HANDLE_FORGERY');
      await expectTrap(run(attack(buildForgedHandleRespond()), callbacks), 'INVALID_HANDLE_FORGERY');
      await expectTrap(run(attack(buildInspectableHandleRespond()), callbacks), 'INVALID_HANDLE_FORGERY');
      expect(responses).toEqual([]);
    });

    it('traps a handle from an earlier request', async () => {
      const first = scriptedHost();
      await run(attack(guestWasm('mode_a_reseller'), 'mode_a_open_reseller'), first.callbacks);
      expect(first.responses).toMatchObject([{ via: 'handle', handle: { id: 1 } }]);
      await expectTrap(run(attack(buildForgedHandleRespond(1)), first.callbacks), 'INVALID_HANDLE_FORGERY');
      await expectTrap(run(attack(buildForgedHandleRead(1)), first.callbacks), 'INVALID_HANDLE_FORGERY');
    });

    it('reports handle_info problems as recoverable errors', async () => {
      const call = async (handle: number, cap: number) =>
        (await run(attack(buildHandleInfo(handle, cap)), scriptedHost().callbacks)).returnCode;
      expect(await call(999, 256)).toBe(ABI_ERR.ERR_BAD_HANDLE);
      expect(await call(1, 4)).toBe(ABI_ERR.ERR_BUF_TOO_SMALL);
      expect(await call(1, 256)).toBeGreaterThan(0);
    });
  });

  describe('RT-17', () => {
    it('stops an infinite loop by fuel and reports all of it as consumed', async () => {
      const error = await expectTrap(
        run(attack(buildInfiniteLoop(), undefined, { maxFuel: 1_000_000n }), scriptedHost().callbacks), 'OUT_OF_FUEL');
      expect(error.fuelConsumed).toBe(1_000_000n);
    });

    it('allows a call depth of 128 and traps the next one', async () => {
      // The entry function is the first frame.
      await expect(run(attack(buildMutualRecursion(127)), scriptedHost().callbacks)).resolves.toMatchObject({ returnCode: 0 });
      const error = await expectTrap(run(attack(buildMutualRecursion(128)), scriptedHost().callbacks), 'CALL_DEPTH_EXCEEDED');
      expect(error.fuelConsumed).toBeGreaterThan(0n);
      expect(error.fuelConsumed).toBeLessThan(10_000n);
    });

    it('classifies a plain trap', async () => {
      const bytes = buildGuest({ code: () => [op.unreachable] });
      await expectTrap(run(attack(bytes), scriptedHost().callbacks), 'GUEST_TRAP_UNREACHABLE');
    });

    it('fails with WALL_TIMEOUT and aborts the upstream call when it never ends', async () => {
      let signal: AbortSignal | undefined;
      const host = scriptedHost({
        overrides: {
          streamUpstreamToBuyer: (_p, _e, _m, ctx) => { signal = ctx.signal; return new Promise(() => {}); },
        },
      });
      const sandbox = attack(guestWasm('mode_a_reseller'), 'mode_a_open_reseller', { wallTimeoutMs: 400 });
      await expectTrap(run(sandbox, host.callbacks, { reqMeta: meta({ stream: true }) }), 'WALL_TIMEOUT');
      expect(signal?.aborted).toBe(true);
    });

    it('does not count upstream time against the guest CPU budget', async () => {
      const host = scriptedHost({
        sealed: () => new Promise((resolve) => { setTimeout(() => resolve(exchange()), 600); }),
      });
      const sandbox = attack(guestWasm('mode_a_reseller'), 'mode_a_open_reseller', { guestCpuTimeoutMs: 300 });
      await expect(run(sandbox, host.callbacks)).resolves.toMatchObject({ outputDisposition: 'verbatim_upstream_passthrough' });
    });
  });

  it.each([
    'upstream_stream_to_buyer', 'respond_from_handle', 'respond_transform_handle', 'respond_error',
  ] as const)('RT-18 traps %s after streaming', async (second) => {
    const host = scriptedHost();
    await expectTrap(run(attack(buildDoubleSink(second)), host.callbacks), 'DOUBLE_STREAM_OR_SINK_LOCKED');
    expect(host.upstream).toHaveLength(1);
    expect(host.responses).toEqual([]);
  });

  it('RT-18 keeps the sink locked after an aborted stream', async () => {
    const host = scriptedHost({ stream: () => exchange(200, false) });
    await expectTrap(run(attack(buildDoubleSink('respond_error')), host.callbacks), 'DOUBLE_STREAM_OR_SINK_LOCKED');
  });

  it('accepts only the closed respond_error enums', async () => {
    for (const [status, code, expected] of [
      [502, 2, 0], [400, 4, 0], [504, 5, 0], [200, 2, -3], [500, 2, -3], [502, 0, -3], [502, 6, -3],
    ] as const) {
      const host = scriptedHost();
      const result = await run(attack(buildRespondError(status, code)), host.callbacks);
      expect(result.returnCode).toBe(expected);
      expect(result.sinkState).toBe(expected === 0 ? 'COMMITTED' : 'OPEN');
      expect(host.responses).toHaveLength(expected === 0 ? 1 : 0);
    }
  });

  it('checks transform ops and metadata lengths', async () => {
    for (const [opId, metaText, expected] of [
      [1, '{"schemaVersion":1}', 0], [1, 'x'.repeat(1024), 0], [1, 'x'.repeat(1025), -3],
      [2, '', 0], [2, '{}', -3], [3, '', -3], [0, '', -3],
      // Lengths are UTF-8 bytes: 512 two-byte characters fit, one more does not.
      [1, 'é'.repeat(512), 0], [1, 'é'.repeat(513), -3],
    ] as const) {
      const host = scriptedHost();
      const result = await run(attack(buildTransform(opId, metaText)), host.callbacks);
      expect([opId, metaText.length, result.returnCode]).toEqual([opId, metaText.length, expected]);
      expect(host.responses).toHaveLength(expected === 0 ? 1 : 0);
    }
  });

  it('passes TRANSFORM_CAP_EXCEEDED through from the host transform', async () => {
    const host = scriptedHost({
      overrides: { respondTransformHandle: () => { throw new WasmSandboxError('TRANSFORM_CAP_EXCEEDED', 'too much redacted'); } },
    });
    const error = await expectTrap(run(attack(buildTransform(2, '')), host.callbacks), 'TRANSFORM_CAP_EXCEEDED');
    expect(error.message).toBe('TRANSFORM_CAP_EXCEEDED: too much redacted');
    expect(error.fuelConsumed).toBeGreaterThan(0n);
  });

  it('rethrows an unexpected host callback error unchanged', async () => {
    const bug = new Error('host bug');
    const host = scriptedHost({ sealed: () => { throw bug; } });
    await expect(run(attack(buildFanOut(1)), host.callbacks)).rejects.toBe(bug);
  });

  it('enforces fan-out limits per mode and policy', async () => {
    const lastResult = async (calls: number, mode: ExecutionMode, status: number, maxUpstreamCalls?: number) => {
      const host = scriptedHost({ sealed: () => exchange(status) });
      const options = maxUpstreamCalls === undefined ? {} : { maxUpstreamCalls };
      const { returnCode } = await run(attack(buildFanOut(calls), mode, options), host.callbacks);
      return [returnCode, host.upstream.length];
    };
    expect(await lastResult(2, 'mode_b_private_verbatim', 503)).toEqual([2, 2]);
    expect(await lastResult(3, 'mode_b_private_verbatim', 503)).toEqual([ABI_ERR.ERR_FANOUT_LIMIT, 2]);
    expect(await lastResult(2, 'mode_b_private_verbatim', 200)).toEqual([ABI_ERR.ERR_FANOUT_LIMIT, 1]);
    expect(await lastResult(9, 'mode_b_private_transformed', 200)).toEqual([ABI_ERR.ERR_FANOUT_LIMIT, 8]);
    expect(await lastResult(3, 'mode_b_private_transformed', 200, 2)).toEqual([ABI_ERR.ERR_FANOUT_LIMIT, 2]);
  });

  describe('MED-01 a second call is only ever a retry', () => {
    const SINGLE_DELIVERY = ['mode_a_open_reseller', 'mode_b_private_verbatim'] as const;
    const tls = { ok: false, errno: ABI_ERR.ERR_UPSTREAM_TLS } as const;
    const aborted = { ok: false, errno: ABI_ERR.ERR_STREAM_ABORTED } as const;
    const refused = { ok: false, errno: ABI_ERR.ERR_UPSTREAM_HTTP } as const;
    const twoCalls = async (mode: ExecutionMode, first: SealedCallOutcome) => {
      const host = scriptedHost({ sealed: (_c, i) => (i === 0 ? first : exchange()) });
      const { returnCode } = await run(attack(buildFanOut(2), mode), host.callbacks);
      return { returnCode, attempts: host.upstream.length };
    };

    describe.each(SINGLE_DELIVERY)('%s', (mode) => {
      it.each([
        ['a complete 200', exchange()], ['HTTP 400', exchange(400, false)], ['HTTP 401', exchange(401, false)],
        ['HTTP 403', exchange(403, false)], ['HTTP 404', exchange(404, false)], ['HTTP 302', exchange(302, false)],
        ['a refusal by egress policy', refused],
      ])('refuses it after %s', async (_name, first) => {
        expect(await twoCalls(mode, first)).toEqual({ returnCode: ABI_ERR.ERR_FANOUT_LIMIT, attempts: 1 });
      });

      it.each([
        ['HTTP 429', exchange(429, false)], ['HTTP 500', exchange(500, false)], ['HTTP 599', exchange(599, false)],
        ['a truncated 200', exchange(200, false)], ['a TLS failure', tls], ['a lost connection', aborted],
      ])('allows it after %s', async (_name, first) => {
        const { returnCode, attempts } = await twoCalls(mode, first);
        expect(returnCode).toBeGreaterThan(0);
        expect(attempts).toBe(2);
      });
    });

    it('does not restrict modes that may combine several calls', async () => {
      for (const mode of ['mode_a_open_logic', 'mode_b_private_transformed'] as const) {
        for (const first of [exchange(), exchange(400, false)]) {
          expect((await twoCalls(mode, first)).attempts).toBe(2);
        }
      }
    });
  });

  it('gives the host an envelope copy that later guest writes cannot change', async () => {
    const host = scriptedHost();
    await run(attack(buildEnvelopeScribbler()), host.callbacks);
    expect(Buffer.from(host.upstream[0]!.env).toString()).toBe(STATIC_ENVELOPE);
  });

  it('derives det_random from the request seed', async () => {
    const randomFor = async (seed: Uint8Array): Promise<Buffer> => {
      const host = scriptedHost();
      await run(attack(buildDetRandomEcho(40)), host.callbacks, { detRandomSeed: seed });
      const [response] = host.responses;
      if (response?.via !== 'bytes') throw new Error('expected a bytes response');
      return response.body;
    };
    const seed = sha256(Buffer.from('seed'));
    const first = await randomFor(seed);
    expect(first).toEqual(new DetRandom(seed).next(80));
    expect(await randomFor(seed)).toEqual(first);
    expect(await randomFor(sha256(seed))).not.toEqual(first);
  });

  describe('L-08 det_random limits', () => {
    const lastResult = async (lengths: readonly number[]): Promise<number> =>
      (await run(attack(buildDetRandomCalls(lengths)), scriptedHost().callbacks)).returnCode;
    const fullCalls = Array<number>(MAX_DET_RANDOM_TOTAL_BYTES / MAX_DET_RANDOM_BYTES).fill(MAX_DET_RANDOM_BYTES);

    it('allows 4096 bytes per call', async () => {
      expect([MAX_DET_RANDOM_BYTES, MAX_DET_RANDOM_TOTAL_BYTES]).toEqual([4096, 65_536]);
      expect(await lastResult([4096])).toBe(4096);
      expect(await lastResult([4097])).toBe(ABI_ERR.ERR_INVALID_ARG);
    });

    it('allows 65536 bytes per request', async () => {
      expect(await lastResult(fullCalls)).toBe(4096);
      expect(await lastResult([...fullCalls, 1])).toBe(ABI_ERR.ERR_INVALID_ARG);
      expect(await lastResult([...fullCalls, 0])).toBe(0);
      expect(await lastResult([...fullCalls.slice(1), 4095, 2])).toBe(ABI_ERR.ERR_INVALID_ARG);
      expect(await lastResult([...fullCalls.slice(1), 4095, 2, 1])).toBe(1); // a refused call costs nothing
    });

    it('starts afresh with every request', async () => {
      const sandbox = attack(buildDetRandomCalls(fullCalls));
      for (let i = 0; i < 2; i++) expect((await run(sandbox, scriptedHost().callbacks)).returnCode).toBe(4096);
    });
  });

  it('serves concurrent requests independently', async () => {
    const sandbox = attack(guestWasm('mode_a_reseller'), 'mode_a_open_reseller');
    const models = ['m-0', 'm-1', 'm-2', 'm-3'];
    const seen = await Promise.all(models.map(async (model, i) => {
      const host = scriptedHost({
        sealed: () => new Promise((resolve) => { setTimeout(() => resolve(exchange()), (models.length - i) * 20); }),
      });
      await run(sandbox, host.callbacks, { reqMeta: meta({ model }) });
      return host.envelope(0)['targetModel'];
    }));
    expect(seen).toEqual(models);
  });
});

// ---------------------------------------------------------------------------
// Worker specifics
// ---------------------------------------------------------------------------

describe('worker backend', () => {
  it('is the default', () => {
    expect(sandboxFor(buildMinimalGuest()).backend).toBe('worker');
  });

  it.each([
    ['CPU', { guestCpuTimeoutMs: 50 }, /guest CPU time/],
    ['outer wall', { wallTimeoutMs: 150 }, /wall-clock time/],
  ] as const)('RT-17 kills a spinning guest on the %s timer, and its thread with it', async (_name, options, message) => {
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    try {
      const sandbox = sandboxFor(buildInfiniteLoop(), 'mode_a_open_logic', options);
      const error = await expectTrap(run(sandbox, scriptedHost().callbacks), 'WALL_TIMEOUT');
      expect(error.message).toMatch(message);
      const workers = terminate.mock.contexts as Worker[];
      expect(workers.length).toBeGreaterThan(0);
      // Node sets the id to -1 when the thread has exited. `run` settles only after that,
      // so this holds at once, however slow the machine is.
      expect(workers.map((worker) => worker.threadId)).toEqual(workers.map(() => -1));
    } finally {
      terminate.mockRestore();
    }
  });

  it('hands the worker only the documented fields, in exactly sized buffers', () => {
    const { module } = sandboxFor(buildMinimalGuest());
    const input = buildGuestRunInput(module, {
      reqMeta: Buffer.from('small, so Node takes it from the shared pool'),
      reqBody: Buffer.from('body'),
      readonlyAssets: { 0: Buffer.from('asset') },
      callbacks: scriptedHost().callbacks,
    });
    expect(Object.keys(input).sort()).toEqual([
      'allowedImports', 'detRandomSeed', 'instrumentedBytes', 'maxFuel', 'readonlyAssets', 'reqBodyBytes', 'reqMetaBytes',
    ]);
    const buffers = [
      input.instrumentedBytes, input.reqMetaBytes, input.reqBodyBytes, input.detRandomSeed, input.readonlyAssets['0']!,
    ];
    for (const buffer of buffers) expect(buffer.buffer.byteLength).toBe(buffer.length);
  });

  it('also runs under tsx', () => {
    const url = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);
    const script = `
      import { WasmSandbox } from ${url('../src/wasm/sandbox.ts')};
      import { buildMinimalGuest } from ${url('../src/wasm/test-wasm-builder.ts')};
      const sandbox = WasmSandbox.fromRawWasm(buildMinimalGuest(), { executionMode: 'mode_b_private_verbatim' }, 1000n);
      const result = await sandbox.run({ reqMeta: '{}', callbacks: {} });
      console.log(sandbox.backend, result.returnCode, String(result.fuelConsumed));
    `;
    const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8',
    });
    expect(out.trim()).toBe('worker 0 2');
  });
});

// ---------------------------------------------------------------------------
// Host ABI units
// ---------------------------------------------------------------------------

describe('guest memory helpers', () => {
  const memory = (): WasmMemory => new wasmApi.Memory({ initial: 1, maximum: 4 });
  const oob = (fn: () => unknown): void => {
    let error: unknown;
    try { fn(); } catch (e) { error = e; }
    expect((error as WasmSandboxError | undefined)?.code).toBe('OUT_OF_BOUNDS_SLICE');
  };

  it('rejects every malformed slice', () => {
    const mem = memory();
    for (const [ptr, len] of [
      [-8, 16], [0, -1], [0.5, 1], [0, 1.5], [NaN, 1], [0, Infinity], [65536, 1], [65535, 2], [2 ** 32 - 8, 16], [2 ** 32, 0],
    ] as const) {
      oob(() => readGuestBytes(mem, ptr, len));
      oob(() => writeGuestBytes(mem, ptr, new Uint8Array(0), len));
    }
    oob(() => readGuestBytes(mem, 0, 17, 16));
    oob(() => writeGuestBytes(mem, 0, new Uint8Array(5), 4));
    expect(readGuestBytes(mem, 65536, 0)).toHaveLength(0);
    expect(readGuestBytes(mem, 65520, 16)).toHaveLength(16);
  });

  it('copies in and out, and reads strict UTF-8', () => {
    const mem = memory();
    writeGuestBytes(mem, 10, Buffer.from('héllo'));
    const copy = readGuestBytes(mem, 10, 6);
    writeGuestBytes(mem, 10, Buffer.from('xxxxxx'));
    expect(copy.toString()).toBe('héllo');
    writeGuestBytes(mem, 0, Uint8Array.from([0xff]));
    expect(() => readGuestUtf8(mem, 0, 1)).toThrow(TypeError);
  });

  it('sees memory growth', () => {
    const mem = memory();
    oob(() => readGuestBytes(mem, 65536, 1));
    mem.grow(1);
    expect(readGuestBytes(mem, 65536, 1)).toHaveLength(1);
  });
});

describe('guest imports across suspension', () => {
  const setup = (rpc: Parameters<typeof createGuestImports>[0]['rpc'], allowedImports: readonly string[] = HOST_IMPORT_NAMES) => {
    const memory = new wasmApi.Memory({ initial: 1, maximum: 4 });
    const imports = createGuestImports({
      allowedImports,
      reqMetaBytes: Buffer.from('{}'),
      reqBodyBytes: Buffer.from('0123456789'),
      readonlyAssets: { 0: Buffer.from('asset'), 7: new Uint8Array(0) },
      detRandomSeed: new Uint8Array(32),
      getMemory: () => memory,
      rpc,
    });
    return { memory, sync: imports.sync as Record<string, (...a: number[]) => number>, suspending: imports.suspending };
  };

  it('copies the envelope before awaiting', async () => {
    let release = (): void => {};
    let sent: Uint8Array | undefined;
    const { memory, suspending } = setup((_n, _a, [payload]) => {
      sent = payload;
      return new Promise((resolve) => { release = () => resolve({ ret: 1 }); });
    });
    writeGuestBytes(memory, 0, Buffer.from('original'));
    const pending = suspending['upstream_call_sealed']!(0, 0, 8, 0);
    writeGuestBytes(memory, 0, Buffer.from('tampered'));
    release();
    expect(await pending).toBe(1);
    expect(Buffer.from(sent!).toString()).toBe('original');
  });

  it('writes results through the new buffer when memory grew while suspended', async () => {
    const { memory, suspending } = setup(async () => {
      memory.grow(1); // detaches the buffer that was current before the await
      return { ret: 4, data: Buffer.from('info') };
    });
    expect(await suspending['upstream_handle_info']!(1, 100, 64)).toBe(4);
    expect(readGuestUtf8(memory, 100, 4)).toBe('info');
  });

  it('traps any host call made while another is in flight', async () => {
    let release = (): void => {};
    const { sync, suspending } = setup(() => new Promise((resolve) => { release = () => resolve({ ret: 1 }); }));
    const first = suspending['upstream_call_sealed']!(0, 0, 0, 0);
    await expectTrap(Promise.resolve(suspending['respond_error']!(502, 2)), 'REENTRANT_HOST_CALL');
    expect(() => sync['req_meta']!(0, 8)).toThrow(/REENTRANT_HOST_CALL/);
    release();
    expect(await first).toBe(1);
    expect(sync['req_meta']!(0, 8)).toBe(2); // the lock is released again
  });

  it('answers EPERM for imports outside the allowlist', async () => {
    const { sync, suspending } = setup(() => { throw new Error('must not be reached'); }, ['req_meta']);
    expect(sync['asset_read']!(0, 0, 0, 8)).toBe(ABI_ERR.ERR_EPERM);
    expect(await suspending['respond_bytes']!(200, 0, 0, 0, 0)).toBe(ABI_ERR.ERR_EPERM);
  });

  it('serves bodies and assets with offsets', () => {
    const { memory, sync } = setup(() => ({ ret: 0 }));
    expect(sync['req_body_read']!(7, 0, 64)).toBe(3);
    expect(readGuestUtf8(memory, 0, 3)).toBe('789');
    expect(sync['req_body_read']!(10, 0, 64)).toBe(0);
    expect(sync['req_body_read']!(-1, 0, 64)).toBe(ABI_ERR.ERR_INVALID_ARG);
    expect(sync['asset_read']!(0, 1, 0, 64)).toBe(4);
    expect(sync['asset_read']!(0, 5, 0, 64)).toBe(0);
    expect(sync['asset_read']!(7, 0, 0, 64)).toBe(0);
    expect(sync['asset_read']!(3, 0, 0, 64)).toBe(ABI_ERR.ERR_NOT_FOUND);
    expect(sync['req_meta']!(0, 1)).toBe(ABI_ERR.ERR_BUF_TOO_SMALL);
  });
});

describe('host dispatcher', () => {
  const env = Buffer.from(STATIC_ENVELOPE);
  const dispatcherFor = (executionMode: ExecutionMode, script: HostScript = {}) => {
    const host = scriptedHost(script);
    return { host, dispatcher: createHostAbiDispatcher({ executionMode, callbacks: host.callbacks }) };
  };

  it('locks the sink synchronously, before the upstream answers', async () => {
    let finish = (_o: StreamOutcome): void => {};
    const { dispatcher } = dispatcherFor('mode_a_open_reseller', {
      stream: () => new Promise((resolve) => { finish = resolve; }),
    });
    const pending = dispatcher.dispatch('upstream_stream_to_buyer', [0, 0], [env]);
    expect(dispatcher.state.sinkState).toBe('STREAMING');
    await expectTrap(dispatcher.dispatch('respond_error', [502, 2], []), 'REENTRANT_HOST_CALL');
    finish(exchange());
    expect(await pending).toEqual({ ret: 0 });
    expect(dispatcher.state.sinkState).toBe('COMMITTED');
  });

  it.each([
    [ABI_ERR.ERR_UPSTREAM_TLS, ABI_ERR.ERR_UPSTREAM_TLS],
    [ABI_ERR.ERR_UPSTREAM_HTTP, ABI_ERR.ERR_UPSTREAM_HTTP],
    [ABI_ERR.ERR_ENVELOPE_VIOLATION, ABI_ERR.ERR_STREAM_ABORTED],
  ])('maps a late stream errno %i to %i, so the guest knows the sink is locked', async (errno, expected) => {
    const { dispatcher } = dispatcherFor('mode_a_open_reseller', { stream: () => ({ ok: false, errno }) });
    expect(await dispatcher.dispatch('upstream_stream_to_buyer', [0, 0], [env])).toEqual({ ret: expected });
    expect(dispatcher.state).toMatchObject({ sinkState: 'ABORTED', outputDisposition: 'error_sanitized' });
  });

  it('applies the mode allowlist and envelope modes itself', async () => {
    const { host, dispatcher } = dispatcherFor('mode_b_private_verbatim');
    expect(await dispatcher.dispatch('respond_bytes', [200], [env, env])).toEqual({ ret: ABI_ERR.ERR_EPERM });
    expect(await dispatcher.dispatch('upstream_call_inspectable', [0, 0], [env])).toEqual({ ret: ABI_ERR.ERR_EPERM });
    expect(await dispatcher.dispatch('upstream_call_sealed', [0, 2], [env])).toEqual({ ret: ABI_ERR.ERR_EPERM });
    expect(await dispatcher.dispatch('upstream_call_sealed', [0, 3], [env])).toEqual({ ret: ABI_ERR.ERR_INVALID_ARG });
    expect(await dispatcher.dispatch('upstream_call_sealed', [-1, 0], [env])).toEqual({ ret: ABI_ERR.ERR_INVALID_ARG });
    expect(await dispatcher.dispatch('no_such_import', [], [])).toEqual({ ret: ABI_ERR.ERR_EPERM });
    expect(host.upstream).toEqual([]);
  });

  it('refuses another upstream call once a response is committed', async () => {
    const { host, dispatcher } = dispatcherFor('mode_a_open_logic');
    await dispatcher.dispatch('upstream_call_sealed', [0, 0], [env]);
    expect(await dispatcher.dispatch('respond_from_handle', [1], [])).toEqual({ ret: 0 });
    expect(await dispatcher.dispatch('upstream_call_sealed', [0, 0], [env])).toEqual({ ret: ABI_ERR.ERR_EPERM });
    expect(host.upstream).toHaveLength(1);
  });

  it('does not count failed or truncated calls as upstream work for respond_bytes', async () => {
    for (const outcome of [exchange(500), exchange(200, false)]) {
      const { dispatcher } = dispatcherFor('mode_b_private_transformed', { sealed: () => outcome });
      await dispatcher.dispatch('upstream_call_sealed', [0, 0], [env]);
      await expectTrap(dispatcher.dispatch('respond_bytes', [200], [env, env]), 'ZERO_UPSTREAM_SYNTHESIS');
    }
  });

  it('hides sealed body sizes and destroys handles on close', async () => {
    const { dispatcher } = dispatcherFor('mode_a_open_logic');
    await dispatcher.dispatch('upstream_call_sealed', [0, 0], [env]);
    const { data } = await dispatcher.dispatch('upstream_handle_info', [1, 1024], []);
    expect(parseJsonBytesStrict(data!)).toEqual({
      httpStatus: 200, inspectable: false, servedModel: MODEL, streamCompletedCleanly: true,
    });
    dispatcher.close();
    expect(dispatcher.state.handles.size).toBe(0);
    await expect(dispatcher.dispatch('respond_from_handle', [1], [])).rejects.toThrow(WasmSandboxError);
  });
});
