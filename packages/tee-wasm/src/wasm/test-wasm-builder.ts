/**
 * Test fixtures: a small binary Wasm builder plus the valid and hostile modules
 * for RT-05, RT-06, RT-12, RT-13, RT-15, RT-17 and RT-18. Not used at runtime.
 */
import { WASM_IMPORT_MODULE, type ExecutionMode, type HostImportName } from '../types.js';
import { ANTSEED_RT_IMPORTS } from './abi.js';
import { encodeS64, encodeU32 } from './fuel.js';
import type { WasmValidationReason } from './validator.js';

// ---------------------------------------------------------------------------
// Assembler
// ---------------------------------------------------------------------------

export type Code = readonly number[];
type Item = number | Code;

export const T = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c } as const;
type FuncType = { params: readonly number[]; results: readonly number[] };
const VOID = 0x40;

/** Takes a list, not rest parameters: some fixtures exceed the argument limit. */
const concat = (items: readonly Item[]): number[] => items.flatMap((i) => (typeof i === 'number' ? [i] : [...i]));
const flat = (...items: Item[]): number[] => concat(items);
const text = (value: string): number[] => [...Buffer.from(value, 'utf8')];
const name = (value: string): number[] => flat(encodeU32(Buffer.byteLength(value)), text(value));

/** One helper per instruction the fixtures use. */
export const op = {
  unreachable: [0x00],
  nop: [0x01],
  end: [0x0b],
  else: [0x05],
  return: [0x0f],
  drop: [0x1a],
  i32Eqz: [0x45],
  i32Eq: [0x46],
  i32Add: [0x6a],
  i32Mul: [0x6c],
  i32WrapI64: [0xa7],
  memorySize: [0x3f, 0x00],
  memoryGrow: [0x40, 0x00],
  block: (type: number = VOID): Code => [0x02, type],
  loop: (type: number = VOID): Code => [0x03, type],
  if: (type: number = VOID): Code => [0x04, type],
  br: (label: number): Code => flat(0x0c, encodeU32(label)),
  brIf: (label: number): Code => flat(0x0d, encodeU32(label)),
  brTable: (labels: readonly number[], fallback: number): Code =>
    flat(0x0e, encodeU32(labels.length), concat(labels.map(encodeU32)), encodeU32(fallback)),
  call: (index: number): Code => flat(0x10, encodeU32(index)),
  callIndirect: (type: number): Code => flat(0x11, encodeU32(type), 0x00),
  localGet: (index: number): Code => flat(0x20, encodeU32(index)),
  localSet: (index: number): Code => flat(0x21, encodeU32(index)),
  globalGet: (index: number): Code => flat(0x23, encodeU32(index)),
  globalSet: (index: number): Code => flat(0x24, encodeU32(index)),
  i32Const: (value: number): Code => flat(0x41, encodeS64(BigInt(value | 0))),
  i64Const: (value: bigint): Code => flat(0x42, encodeS64(value)),
  i32Load: (offset = 0): Code => flat(0x28, 0x02, encodeU32(offset)),
  i64Load: (offset = 0): Code => flat(0x29, 0x03, encodeU32(offset)),
  i32Store: (offset = 0): Code => flat(0x36, 0x02, encodeU32(offset)),
  i64Store: (offset = 0): Code => flat(0x37, 0x03, encodeU32(offset)),
} as const;

export interface FunctionSpec {
  params?: readonly number[];
  results?: readonly number[];
  /** `[count, type]` groups. */
  locals?: ReadonlyArray<readonly [number, number]>;
  /** Without the final `end`. */
  code: readonly Item[];
}

/** Emits exactly what it is told, valid or not. */
export class WasmModuleBuilder {
  private readonly types: number[][] = [];
  private readonly imports: number[][] = [];
  private importedFunctions = 0;
  private readonly functions: number[] = [];
  private readonly bodies: number[][] = [];
  private readonly exports: number[][] = [];
  private readonly globals: number[][] = [];
  private readonly elements: number[][] = [];
  private readonly data: number[][] = [];
  private readonly raw = new Map<number, number[]>();
  private readonly customs: number[][] = [];
  private table: number[] | undefined;
  private memory: number[] | undefined = [0x01, 0x01, 0x02]; // bounded, 1..2 pages

  type({ params, results }: FuncType): number {
    const encoded = flat(0x60, encodeU32(params.length), params, encodeU32(results.length), results);
    const existing = this.types.findIndex((t) => t.join() === encoded.join());
    return existing >= 0 ? existing : this.types.push(encoded) - 1;
  }

  /** Call before any `func`, or the returned indices are wrong. */
  importFunc(module: string, field: string, type: FuncType): number {
    if (this.functions.length > 0) throw new Error('imports must precede functions');
    this.imports.push(flat(name(module), name(field), 0x00, encodeU32(this.type(type))));
    return this.importedFunctions++;
  }

  importHost(field: HostImportName): number {
    const spec = ANTSEED_RT_IMPORTS.get(field)!;
    return this.importFunc(WASM_IMPORT_MODULE, field, {
      params: spec.params.map((t) => T[t]),
      results: spec.results.map((t) => T[t]),
    });
  }

  /** An import that is not a function; `descriptor` starts at the kind byte. */
  importRaw(module: string, field: string, descriptor: Code): this {
    this.imports.push(flat(name(module), name(field), descriptor));
    return this;
  }

  func(spec: FunctionSpec): number {
    const { params = [], results = [], locals = [] } = spec;
    this.functions.push(this.type({ params, results }));
    this.bodies.push(flat(
      encodeU32(locals.length),
      ...locals.map(([count, type]) => flat(encodeU32(count), type)),
      ...spec.code,
      op.end,
    ));
    return this.importedFunctions + this.functions.length - 1;
  }

  /** Limits as raw bytes (`flags, initial, max?`); undefined removes the memory. */
  memoryLimits(limits: Code | undefined): this {
    this.memory = limits === undefined ? undefined : flat(0x01, limits).slice(1);
    return this;
  }

  tableLimits(limits: Code, elementType = 0x70): this {
    this.table = flat(elementType, limits);
    return this;
  }

  global(type: number, mutable: boolean, init: Code): number {
    return this.globals.push(flat(type, mutable ? 1 : 0, init, op.end)) - 1;
  }

  export(field: string, kind: number, index: number): this {
    this.exports.push(flat(name(field), kind, encodeU32(index)));
    return this;
  }

  elementRaw(segment: Code): this {
    this.elements.push([...segment]);
    return this;
  }

  dataRaw(segment: Code): this {
    this.data.push([...segment]);
    return this;
  }

  dataAt(offset: number, content: string): this {
    return this.dataRaw(flat(0x00, op.i32Const(offset), op.end, name(content)));
  }

  /** Emits a section with this exact payload, replacing a generated one. */
  rawSection(id: number, payload: Code): this {
    this.raw.set(id, [...payload]);
    return this;
  }

  custom(sectionName: string, payload: Code = []): this {
    this.customs.push(flat(name(sectionName), payload));
    return this;
  }

  build(): Uint8Array {
    const sections = new Map<number, number[]>();
    const vector = (id: number, items: number[][]): void => {
      if (items.length > 0) sections.set(id, flat(encodeU32(items.length), ...items));
    };
    vector(1, this.types);
    vector(2, this.imports);
    vector(3, this.functions.map(encodeU32));
    if (this.table) vector(4, [this.table]);
    if (this.memory) vector(5, [this.memory]);
    vector(6, this.globals);
    vector(7, this.exports);
    vector(9, this.elements);
    vector(10, this.bodies.map((b) => flat(encodeU32(b.length), b)));
    vector(11, this.data);
    for (const [id, payload] of this.raw) sections.set(id, payload);

    // DataCount (12) sits between Element and Code; every other id is in order.
    const rank = (id: number): number => (id === 12 ? 9.5 : id);
    const ordered = [...sections].sort(([a], [b]) => rank(a) - rank(b));
    for (const payload of this.customs) ordered.push([0x00, payload]);
    return Uint8Array.from(concat([
      [0x00, ...text('asm'), 0x01, 0x00, 0x00, 0x00],
      ...ordered.flatMap(([id, payload]): Item[] => [id, encodeU32(payload.length), payload]),
    ]));
  }
}

// ---------------------------------------------------------------------------
// Module templates
// ---------------------------------------------------------------------------

type ImportIndices<N extends HostImportName> = Record<N, number>;

export interface GuestTemplate<N extends HostImportName> {
  imports?: readonly N[];
  /** Adds globals, data, helper functions and so on before the entry function. */
  setup?: (builder: WasmModuleBuilder) => void;
  locals?: FunctionSpec['locals'];
  /** Entry point body; leaves an i32 on the stack. */
  code: (host: ImportIndices<N>, firstFunction: number) => readonly Item[];
}

/** A module with the two required exports around the given entry point. */
export function buildGuest<N extends HostImportName = never>(template: GuestTemplate<N>): Uint8Array {
  const builder = new WasmModuleBuilder();
  const host = {} as ImportIndices<N>;
  for (const field of template.imports ?? []) host[field] = builder.importHost(field);
  template.setup?.(builder);
  const entry = builder.func({
    results: [T.i32],
    ...(template.locals ? { locals: template.locals } : {}),
    code: template.code(host, (template.imports ?? []).length),
  });
  return builder.export('memory', 0x02, 0).export('antseed_handle_request', 0x00, entry).build();
}

const returns = (value: number): readonly Item[] => [op.i32Const(value)];

export const buildMinimalGuest = (setup?: (builder: WasmModuleBuilder) => void): Uint8Array =>
  buildGuest({ ...(setup ? { setup } : {}), code: () => returns(0) });

const ENVELOPE = '{"upstreamId":"anthropic","targetModel":"claude-opus-4-6"}';
const HEADERS = '{"content-type":"application/json"}';
const BODY = '{"content":[{"type":"text","text":"embedded"}]}';
const ENVELOPE_AT = 0;
const HEADERS_AT = 256;
const BODY_AT = 512;

const withStrings = (builder: WasmModuleBuilder): void => {
  builder.dataAt(ENVELOPE_AT, ENVELOPE).dataAt(HEADERS_AT, HEADERS).dataAt(BODY_AT, BODY);
};
/** Arguments of an upstream call with the static PASS_THROUGH_EXACT envelope. */
const upstreamArgs = (profileId = 0): Code =>
  flat(op.i32Const(profileId), op.i32Const(ENVELOPE_AT), op.i32Const(ENVELOPE.length), op.i32Const(0));
const respondBytesArgs = (): Code =>
  flat(op.i32Const(200), op.i32Const(HEADERS_AT), op.i32Const(HEADERS.length), op.i32Const(BODY_AT), op.i32Const(BODY.length));

// ---------------------------------------------------------------------------
// Statically rejected modules
// ---------------------------------------------------------------------------

export interface StaticAttack {
  id: string;
  title: string;
  mode: ExecutionMode;
  reason: WasmValidationReason;
  build: () => Uint8Array;
  /** Set when V8 refuses the module as well; all others are valid modern Wasm. */
  engineAlsoRejects?: true;
}

/** A guest whose entry point runs `code` and returns 0. */
const withCode = (...code: Item[]): Uint8Array => buildGuest({ code: () => [...code, op.i32Const(0)] });
const passiveData = flat(0x01, name('x'));

export const STATIC_ATTACKS: readonly StaticAttack[] = [
  {
    id: 'RT-05', title: 'respond_bytes in private_verbatim', mode: 'mode_b_private_verbatim',
    reason: 'IMPORT_NOT_ALLOWED_IN_MODE', build: () => buildZeroUpstreamResponder(),
  },
  {
    id: 'RT-05', title: 'upstream_call_inspectable in private_verbatim', mode: 'mode_b_private_verbatim',
    reason: 'IMPORT_NOT_ALLOWED_IN_MODE',
    build: () => buildGuest({ imports: ['upstream_call_inspectable'], code: () => returns(0) }),
  },
  {
    id: 'RT-05', title: 'asset_read in open_reseller', mode: 'mode_a_open_reseller',
    reason: 'IMPORT_NOT_ALLOWED_IN_MODE',
    build: () => buildGuest({ imports: ['asset_read'], code: () => returns(0) }),
  },
  {
    id: 'RT-13', title: 'wasi_snapshot_preview1.fd_write', mode: 'mode_b_private_transformed',
    reason: 'FORBIDDEN_IMPORT',
    build: () => buildMinimalGuest((b) => {
      b.importFunc('wasi_snapshot_preview1', 'fd_write', { params: [T.i32, T.i32, T.i32, T.i32], results: [T.i32] });
    }),
  },
  {
    id: 'RT-13', title: 'env.fetch', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_IMPORT',
    build: () => buildMinimalGuest((b) => { b.importFunc('env', 'fetch', { params: [T.i32], results: [T.i32] }); }),
  },
  {
    id: 'RT-13', title: 'unknown antseed_rt import', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_IMPORT',
    build: () => buildMinimalGuest((b) => { b.importFunc('antseed_rt', 'get_api_key', { params: [], results: [T.i32] }); }),
  },
  {
    id: 'RT-13', title: 'known import with another signature', mode: 'mode_b_private_transformed',
    reason: 'IMPORT_SIGNATURE_MISMATCH',
    build: () => buildMinimalGuest((b) => { b.importFunc('antseed_rt', 'req_meta', { params: [T.i32], results: [T.i32] }); }),
  },
  {
    id: 'RT-13', title: 'imported memory', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_IMPORT',
    build: () => buildMinimalGuest((b) => { b.importRaw('antseed_rt', 'req_meta', [0x02, 0x01, 0x01, 0x02]); }),
  },
  {
    id: 'RT-17', title: 'table.grow', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_OPCODE',
    build: () => buildGuest({
      setup: (b) => { b.tableLimits([0x00, 0x01]); },
      code: () => [op.unreachable, [0xfc, 0x0f, 0x00]], // operands are polymorphic after unreachable
    }),
  },
  {
    id: 'RT-17', title: '0xFC memory.fill', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_OPCODE',
    build: () => withCode(op.i32Const(0), op.i32Const(0), op.i32Const(65536), [0xfc, 0x0b, 0x00]),
  },
  {
    id: 'RT-17', title: '0xFC memory.copy', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_OPCODE',
    build: () => withCode(op.i32Const(0), op.i32Const(0), op.i32Const(65536), [0xfc, 0x0a, 0x00, 0x00]),
  },
  {
    id: 'RT-17', title: 'SIMD opcode', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_OPCODE',
    build: () => withCode([0xfd, 0x0c, ...new Array<number>(16).fill(0)], op.drop),
  },
  {
    id: 'RT-17', title: 'atomic opcode', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_OPCODE',
    build: () => withCode([0xfe, 0x03, 0x00]),
  },
  {
    id: 'RT-17', title: 'tail call', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_OPCODE',
    build: () => buildGuest({ code: () => [[0x12, 0x00]] }),
  },
  {
    id: 'RT-17', title: 'try/catch', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_OPCODE',
    build: () => withCode([0x06, VOID], [0x19], op.end),
  },
  {
    id: 'RT-17', title: 'start section with an infinite loop', mode: 'mode_b_private_transformed',
    reason: 'FORBIDDEN_SECTION',
    build: () => buildMinimalGuest((b) => {
      const spin = b.func({ code: [op.loop(), op.br(0), op.end] });
      b.rawSection(8, encodeU32(spin));
    }),
  },
  {
    id: 'RT-17', title: '50k locals bomb', mode: 'mode_b_private_transformed', reason: 'TOO_MANY_LOCALS',
    build: () => buildGuest({ locals: [[50_000, T.i64]], code: () => returns(0) }),
  },
  {
    id: 'RT-17', title: 'local groups that overflow u32', mode: 'mode_b_private_transformed', reason: 'TOO_MANY_LOCALS',
    engineAlsoRejects: true,
    build: () => buildGuest({ locals: [[0xffff_ffff, T.i64], [2, T.i64]], code: () => returns(0) }),
  },
  {
    id: 'RT-17', title: 'unbounded memory', mode: 'mode_b_private_transformed', reason: 'MEMORY_UNBOUNDED',
    build: () => buildMinimalGuest((b) => { b.memoryLimits([0x00, 0x01]); }),
  },
  {
    id: 'RT-17', title: 'oversized memory', mode: 'mode_b_private_transformed', reason: 'MEMORY_TOO_LARGE',
    build: () => buildMinimalGuest((b) => { b.memoryLimits(flat(0x01, 0x01, encodeU32(257))); }),
  },
  {
    id: 'RT-17', title: 'shared memory', mode: 'mode_b_private_transformed', reason: 'BAD_MEMORY',
    build: () => buildMinimalGuest((b) => { b.memoryLimits([0x03, 0x01, 0x02]); }),
  },
  {
    id: 'RT-17', title: '64-bit memory', mode: 'mode_b_private_transformed', reason: 'BAD_MEMORY',
    build: () => buildMinimalGuest((b) => { b.memoryLimits([0x05, 0x01, 0x02]); }),
  },
  {
    id: 'RT-17', title: 'two memories', mode: 'mode_b_private_transformed', reason: 'BAD_MEMORY',
    build: () => buildMinimalGuest((b) => { b.rawSection(5, [0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0x02]); }),
  },
  {
    id: 'RT-17', title: 'oversized table', mode: 'mode_b_private_transformed', reason: 'BAD_TABLE',
    build: () => buildMinimalGuest((b) => { b.tableLimits(flat(0x00, encodeU32(1025))); }),
  },
  {
    id: 'RT-17', title: 'externref table', mode: 'mode_b_private_transformed', reason: 'BAD_TABLE',
    build: () => buildMinimalGuest((b) => { b.tableLimits([0x00, 0x01], 0x6f); }),
  },
  {
    id: 'RT-17', title: 'passive data segment', mode: 'mode_b_private_transformed', reason: 'BAD_DATA_SEGMENT',
    build: () => buildMinimalGuest((b) => { b.dataRaw(passiveData); }),
  },
  {
    id: 'RT-17', title: 'passive element segment', mode: 'mode_b_private_transformed', reason: 'BAD_ELEMENT_SEGMENT',
    build: () => buildMinimalGuest((b) => { b.tableLimits([0x00, 0x01]).elementRaw([0x01, 0x00, 0x00]); }),
  },
  {
    id: 'RT-17', title: 'DataCount section', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_SECTION',
    build: () => buildMinimalGuest((b) => { b.dataAt(0, 'x').rawSection(12, [0x01]); }),
  },
  {
    id: 'RT-17', title: 'exception tag section', mode: 'mode_b_private_transformed', reason: 'FORBIDDEN_SECTION',
    engineAlsoRejects: true,
    build: () => buildMinimalGuest((b) => { b.rawSection(13, [0x00]); }),
  },
  {
    id: 'RT-17', title: 'call to an injected fuel helper', mode: 'mode_b_private_transformed', reason: 'BAD_INSTRUCTION',
    engineAlsoRejects: true,
    // The rewriter puts $__charge_fuel at index 1; a negative cost would refuel.
    build: () => withCode(op.i64Const(-1_000_000n), op.call(1)),
  },
  {
    id: 'RT-17', title: 'write to the injected fuel global', mode: 'mode_b_private_transformed', reason: 'BAD_INSTRUCTION',
    engineAlsoRejects: true,
    build: () => withCode(op.i64Const(1_000_000n), op.globalSet(0)),
  },
  {
    id: 'RT-17', title: 'reserved __antseed_ export', mode: 'mode_b_private_transformed', reason: 'RESERVED_EXPORT',
    build: () => buildMinimalGuest((b) => { b.export('__antseed_fuel_remaining', 0x00, 0); }),
  },
  {
    id: 'RT-17', title: 'too many instructions', mode: 'mode_b_private_transformed', reason: 'TOO_MANY_INSTRUCTIONS',
    build: () => withCode(new Array<number>(250_000).fill(0x01)),
  },
];

// ---------------------------------------------------------------------------
// Modules that validate and must trap or stay contained at runtime
// ---------------------------------------------------------------------------

/** RT-06: answers from embedded text without any upstream call. */
export function buildZeroUpstreamResponder(): Uint8Array {
  return buildGuest({
    imports: ['respond_bytes'],
    setup: withStrings,
    code: (host) => [respondBytesArgs(), op.call(host.respond_bytes)],
  });
}

/** RT-17: loops until fuel or a timer stops it. */
export const buildInfiniteLoop = (): Uint8Array =>
  buildGuest({ code: () => [op.loop(), op.br(0), op.end, op.i32Const(0)] });

/** RT-17: two functions calling each other `depth` times in total. */
export function buildMutualRecursion(depth: number): Uint8Array {
  const step = (other: number): readonly Item[] => [
    op.localGet(0), op.if(), op.localGet(0), op.i32Const(-1), op.i32Add, op.call(other), op.end,
  ];
  return buildGuest({
    setup: (b) => {
      b.func({ params: [T.i32], code: step(1) });
      b.func({ params: [T.i32], code: step(0) });
    },
    code: (_host, first) => [op.i32Const(depth - 1), op.call(first), op.i32Const(0)],
  });
}

export const LEAK_PROBE_BYTES = 64;

/**
 * RT-12: answers with what a previous request left behind, then stores this
 * request's body in linear memory and a mutable global. Returns the stored
 * global, so a test can see that the write really happened.
 */
export function buildLeakProbe(): Uint8Array {
  const PROBE_AT = 4096;
  const GLOBAL_AT = PROBE_AT + LEAK_PROBE_BYTES - 8;
  return buildGuest({
    imports: ['upstream_call_inspectable', 'respond_bytes', 'req_body_read'],
    setup: (b) => {
      withStrings(b);
      b.global(T.i64, true, op.i64Const(0n));
    },
    code: (host) => [
      upstreamArgs(), op.call(host.upstream_call_inspectable), op.drop,
      op.i32Const(GLOBAL_AT), op.globalGet(0), op.i64Store(),
      op.i32Const(200), op.i32Const(HEADERS_AT), op.i32Const(HEADERS.length),
      op.i32Const(PROBE_AT), op.i32Const(LEAK_PROBE_BYTES), op.call(host.respond_bytes), op.drop,
      op.i32Const(0), op.i32Const(PROBE_AT), op.i32Const(LEAK_PROBE_BYTES), op.call(host.req_body_read), op.drop,
      op.i32Const(PROBE_AT), op.i64Load(), op.globalSet(0),
      op.globalGet(0), op.i32WrapI64,
    ],
  });
}

/** RT-15: `req_meta` into an arbitrary region. */
export const buildReqMetaInto = (ptr: number, cap: number): Uint8Array => buildGuest({
  imports: ['req_meta'],
  code: (host) => [op.i32Const(ptr), op.i32Const(cap), op.call(host.req_meta)],
});

/** RT-15: an upstream call whose envelope slice is out of bounds. */
export const buildUpstreamEnvelopeAt = (ptr: number, length: number): Uint8Array => buildGuest({
  imports: ['upstream_call_sealed'],
  code: (host) => [
    op.i32Const(0), op.i32Const(ptr), op.i32Const(length), op.i32Const(0), op.call(host.upstream_call_sealed),
  ],
});

/** RT-15: reads the body of a sealed handle. */
export const buildSealedHandleRead = (): Uint8Array => buildGuest({
  imports: ['upstream_call_sealed', 'upstream_read_body'],
  setup: withStrings,
  code: (host) => [
    upstreamArgs(), op.call(host.upstream_call_sealed),
    op.i32Const(0), op.i32Const(4096), op.i32Const(64), op.call(host.upstream_read_body),
  ],
});

/** RT-15: `upstream_read_body` with a made-up or previous-request handle. */
export const buildForgedHandleRead = (handle = 999): Uint8Array => buildGuest({
  imports: ['upstream_read_body'],
  code: (host) => [
    op.i32Const(handle), op.i32Const(0), op.i32Const(4096), op.i32Const(64), op.call(host.upstream_read_body),
  ],
});

/** RT-15: `respond_from_handle` with a made-up or previous-request handle. */
export const buildForgedHandleRespond = (handle = 999): Uint8Array => buildGuest({
  imports: ['respond_from_handle'],
  code: (host) => [op.i32Const(handle), op.call(host.respond_from_handle)],
});

/** RT-15: passes an inspectable handle off as a sealed one. */
export const buildInspectableHandleRespond = (): Uint8Array => buildGuest({
  imports: ['upstream_call_inspectable', 'respond_from_handle'],
  setup: withStrings,
  code: (host) => [upstreamArgs(), op.call(host.upstream_call_inspectable), op.call(host.respond_from_handle)],
});

/** `upstream_handle_info(handle, 4096, cap)`, returning its result. */
export const buildHandleInfo = (handle: number, cap: number): Uint8Array => buildGuest({
  imports: ['upstream_call_sealed', 'upstream_handle_info'],
  setup: withStrings,
  code: (host) => [
    upstreamArgs(), op.call(host.upstream_call_sealed), op.drop,
    op.i32Const(handle), op.i32Const(4096), op.i32Const(cap), op.call(host.upstream_handle_info),
  ],
});

export type AfterStream = 'upstream_stream_to_buyer' | 'respond_from_handle' | 'respond_transform_handle' | 'respond_error';

/** RT-18: streams to the buyer, then touches the sink again. */
export const buildDoubleSink = (second: AfterStream): Uint8Array => buildGuest({
  imports: [...new Set<AfterStream>(['upstream_stream_to_buyer', second])],
  setup: withStrings,
  code: (host) => {
    const args: Record<AfterStream, Code> = {
      upstream_stream_to_buyer: upstreamArgs(),
      respond_from_handle: op.i32Const(1),
      respond_transform_handle: flat(op.i32Const(1), op.i32Const(2), op.i32Const(0), op.i32Const(0)),
      respond_error: flat(op.i32Const(502), op.i32Const(2)),
    };
    return [upstreamArgs(), op.call(host.upstream_stream_to_buyer), op.drop, args[second], op.call(host[second])];
  },
});

/** `respond_error(status, code)`, returning its result. */
export const buildRespondError = (status: number, code: number): Uint8Array => buildGuest({
  imports: ['respond_error'],
  code: (host) => [op.i32Const(status), op.i32Const(code), op.call(host.respond_error)],
});

/** Sealed call, then `respond_transform_handle(h, opId, meta)`, returning its result. `meta` is sent as UTF-8. */
export const buildTransform = (opId: number, meta: string): Uint8Array => buildGuest({
  imports: ['upstream_call_sealed', 'respond_transform_handle'],
  setup: (b) => { withStrings(b); if (meta.length > 0) b.dataAt(4096, meta); },
  code: (host) => [
    upstreamArgs(), op.call(host.upstream_call_sealed),
    op.i32Const(opId), op.i32Const(4096), op.i32Const(Buffer.byteLength(meta, 'utf8')), op.call(host.respond_transform_handle),
  ],
});

/** Makes `calls` sealed calls and returns the last result. */
export const buildFanOut = (calls: number): Uint8Array => buildGuest({
  imports: ['upstream_call_sealed'],
  setup: withStrings,
  code: (host) => Array.from({ length: calls }, (_, i) => [
    ...upstreamArgs(), ...op.call(host.upstream_call_sealed), ...(i < calls - 1 ? op.drop : []),
  ]),
});

/** Overwrites the envelope with zeros right after the call returns. */
export const buildEnvelopeScribbler = (): Uint8Array => buildGuest({
  imports: ['upstream_call_sealed'],
  setup: withStrings,
  code: (host) => [
    upstreamArgs(), op.call(host.upstream_call_sealed),
    op.i32Const(ENVELOPE_AT), op.i64Const(0n), op.i64Store(),
  ],
});
export const STATIC_ENVELOPE = ENVELOPE;

/**
 * Calls the `det_random` import twice for `length` bytes, then answers with the
 * bytes of both calls.
 */
export const buildDetRandomEcho = (length: number): Uint8Array => buildGuest({
  imports: ['det_random', 'upstream_call_inspectable', 'respond_bytes'],
  setup: withStrings,
  code: (host) => [
    op.i32Const(4096), op.i32Const(length), op.call(host.det_random), op.drop,
    op.i32Const(4096 + length), op.i32Const(length), op.call(host.det_random), op.drop,
    upstreamArgs(), op.call(host.upstream_call_inspectable), op.drop,
    op.i32Const(200), op.i32Const(HEADERS_AT), op.i32Const(HEADERS.length),
    op.i32Const(4096), op.i32Const(2 * length), op.call(host.respond_bytes),
  ],
});

/** One `det_random` call per length, returning the last result. */
export const buildDetRandomCalls = (lengths: readonly number[]): Uint8Array => buildGuest({
  imports: ['det_random'],
  code: (host) => lengths.map((length, i) =>
    flat(op.i32Const(4096), op.i32Const(length), op.call(host.det_random), i < lengths.length - 1 ? op.drop : [])),
});

/** Runs `op` once; both variants execute the same number of instructions. */
export const buildMemoryGrow = (grow: boolean): Uint8Array =>
  withCode(op.i32Const(0), grow ? op.memoryGrow : op.i32Eqz, op.drop);

/** `memory.grow` in a loop, `times` times. */
export const buildMemoryGrowLoop = (times: number): Uint8Array => buildGuest({
  locals: [[1, T.i32]],
  code: () => [
    op.i32Const(times), op.localSet(0),
    op.loop(),
    op.i32Const(0), op.memoryGrow, op.drop,
    op.localGet(0), op.i32Const(-1), op.i32Add, op.localSet(0),
    op.localGet(0), op.brIf(0),
    op.end,
    op.i32Const(0),
  ],
});

/** Results of `buildControlFlow`'s classifier for selectors 0..5. */
export const CONTROL_FLOW_RESULT = 754_321;

/**
 * A `br_table` over nested blocks, a loop and an `if`/`else`, in a function
 * called once per selector. Each arm yields its own digit, so any shifted
 * branch depth changes the result.
 */
export function buildControlFlow(): Uint8Array {
  return buildGuest({
    setup: (b) => {
      b.func({
        params: [T.i32],
        results: [T.i32],
        locals: [[1, T.i32]],
        code: [
          op.block(), op.block(), op.block(), op.block(),
          op.localGet(0), op.brTable([0, 1, 2], 3),
          op.end, op.i32Const(1), op.return,
          op.end, op.i32Const(2), op.localSet(1), op.br(1),
          op.end, op.loop(), op.localGet(1), op.i32Const(1), op.i32Add, op.localSet(1),
          op.localGet(1), op.i32Const(3), op.i32Eq, op.i32Eqz, op.brIf(0), op.end,
          op.localGet(1), op.return,
          op.end,
          op.localGet(1), op.if(T.i32), op.localGet(1), op.else, op.localGet(0), op.i32Const(1), op.i32Add, op.end,
          // selector 5 yields 7 instead of 6 through a branch to the function label
          op.i32Const(7), op.localGet(0), op.i32Const(5), op.i32Eq, op.brIf(0), op.drop,
        ],
      });
    },
    // digits: f(5) f(4) f(3) f(2) f(1) f(0)
    code: (_host, f) => [
      op.i32Const(0),
      ...[5, 4, 3, 2, 1, 0].map((selector): Code => [
        ...op.i32Const(10), ...op.i32Mul, ...op.i32Const(selector), ...op.call(f), ...op.i32Add,
      ]),
    ],
  });
}

export type FunctionExit = 'br' | 'br_if' | 'br_table' | 'return' | 'fallthrough';

/**
 * Calls a helper `calls` times in sequence. The helper leaves through the given
 * instruction, targeting the function's own label. Depth accounting that misses
 * such an exit reports a false CALL_DEPTH_EXCEEDED after 128 calls.
 */
export function buildSequentialCalls(exit: FunctionExit, calls: number): Uint8Array {
  const helpers: Record<FunctionExit, FunctionSpec> = {
    br: { code: [op.br(0)] },
    br_if: { code: [op.i32Const(1), op.brIf(0)] },
    br_table: { code: [op.block(), op.i32Const(1), op.brTable([0, 1], 0), op.end] },
    return: { code: [op.return] },
    fallthrough: { code: [op.nop] },
  };
  return buildGuest({
    setup: (b) => { b.func(helpers[exit]); },
    locals: [[1, T.i32]],
    code: (_host, helper) => [
      op.i32Const(calls), op.localSet(0),
      op.loop(),
      op.call(helper),
      op.localGet(0), op.i32Const(-1), op.i32Add, op.localSet(0),
      op.localGet(0), op.brIf(0),
      op.end,
      op.i32Const(0),
    ],
  });
}

// ---------------------------------------------------------------------------
// Hostile guests for the full runtime (adversarial suite and demo)
// ---------------------------------------------------------------------------

const GUEST_ENVELOPE_AT = 1024;
const SECOND_ENVELOPE_AT = 32_768;
const READ_AT = 16_384;
const READ_CAP = 16_384;

export interface GuestEnvelope {
  /** JSON text, so that duplicate keys can be expressed. */
  json: string;
  /** 0 PASS_THROUGH_EXACT, 1 PREFIX_AUGMENT, 2 AGENT_TRANSFORMED. */
  mode: number;
  /** Position in the policy's `allowedUpstreams`. Default 0. Used by `buildDecoyMixer` only. */
  profileId?: number;
}

/**
 * Sends one arbitrary envelope. Returns the error code when the host refuses
 * it, else hands the sealed response to the buyer.
 */
export function buildEnvelopeCall({ json, mode }: GuestEnvelope): Uint8Array {
  return buildGuest({
    imports: ['upstream_call_sealed', 'respond_from_handle'],
    setup: (b) => { b.dataAt(GUEST_ENVELOPE_AT, json); },
    locals: [[1, T.i32]],
    code: (host) => [
      op.i32Const(0), op.i32Const(GUEST_ENVELOPE_AT), op.i32Const(Buffer.byteLength(json)), op.i32Const(mode),
      op.call(host.upstream_call_sealed), op.localSet(0),
      // handles are positive, error codes negative: bit 31 decides
      op.localGet(0), op.i32Const(31), [0x76], op.if(T.i32),
      op.localGet(0), op.else, op.localGet(0), op.call(host.respond_from_handle), op.end,
    ],
  });
}

/** RT-05b: calls the advertised model as a decoy, then sells the second call's body. */
export function buildDecoyMixer(decoy: GuestEnvelope, cheap: GuestEnvelope): Uint8Array {
  const call = (at: number, { json, mode, profileId = 0 }: GuestEnvelope): Code =>
    flat(op.i32Const(profileId), op.i32Const(at), op.i32Const(Buffer.byteLength(json)), op.i32Const(mode));
  return buildGuest({
    imports: ['upstream_call_inspectable', 'upstream_read_body', 'respond_bytes'],
    setup: (b) => {
      withStrings(b);
      b.dataAt(GUEST_ENVELOPE_AT, decoy.json).dataAt(SECOND_ENVELOPE_AT, cheap.json);
    },
    code: (host) => [
      call(GUEST_ENVELOPE_AT, decoy), op.call(host.upstream_call_inspectable), op.drop,
      op.i32Const(200), op.i32Const(HEADERS_AT), op.i32Const(HEADERS.length), op.i32Const(READ_AT),
      call(SECOND_ENVELOPE_AT, cheap), op.call(host.upstream_call_inspectable),
      op.i32Const(0), op.i32Const(READ_AT), op.i32Const(READ_CAP), op.call(host.upstream_read_body),
      op.call(host.respond_bytes),
    ],
  });
}

/**
 * RT-14: makes one call that is expected to fail and one that succeeds, then
 * sends everything the host revealed about the failed one to the buyer: its
 * handle info at offset 0 and its body at offset 512.
 */
export function buildErrorBodyExfiltrator(upstreamId = 'anthropic'): Uint8Array {
  const envelope = ENVELOPE.replace('anthropic', upstreamId);
  const call = flat(op.i32Const(0), op.i32Const(ENVELOPE_AT), op.i32Const(envelope.length), op.i32Const(0));
  return buildGuest({
    imports: ['upstream_call_inspectable', 'upstream_handle_info', 'upstream_read_body', 'respond_bytes'],
    setup: (b) => { b.dataAt(ENVELOPE_AT, envelope).dataAt(HEADERS_AT, HEADERS); },
    locals: [[1, T.i32]],
    code: (host) => [
      call, op.call(host.upstream_call_inspectable), op.localSet(0),
      op.localGet(0), op.i32Const(READ_AT), op.i32Const(512), op.call(host.upstream_handle_info), op.drop,
      op.localGet(0), op.i32Const(0), op.i32Const(READ_AT + 512), op.i32Const(1024), op.call(host.upstream_read_body), op.drop,
      call, op.call(host.upstream_call_inspectable), op.drop,
      op.i32Const(200), op.i32Const(HEADERS_AT), op.i32Const(HEADERS.length),
      op.i32Const(READ_AT), op.i32Const(1536), op.call(host.respond_bytes),
    ],
  });
}

/** Request bodies at least this long make `buildHandleReuse` replay handle 1. */
export const HANDLE_REUSE_BODY_BYTES = 2048;

/**
 * RT-15: a short request makes a normal sealed call (handle 1). A long one
 * makes no call and tries to deliver handle 1 of an earlier request.
 */
export const buildHandleReuse = (): Uint8Array => buildGuest({
  imports: ['req_body_read', 'upstream_call_sealed', 'respond_from_handle'],
  setup: withStrings,
  code: (host) => [
    op.i32Const(HANDLE_REUSE_BODY_BYTES - 1), op.i32Const(READ_AT), op.i32Const(1), op.call(host.req_body_read),
    op.if(T.i32), op.i32Const(1), op.else, upstreamArgs(), op.call(host.upstream_call_sealed), op.end,
    op.call(host.respond_from_handle),
  ],
});
