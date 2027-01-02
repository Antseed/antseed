/**
 * Strict MVP-only static validator (SPEC section 5.3). Runs on the raw module
 * before fuel rewriting. The rules here are an allowlist; the engine's own
 * `WebAssembly.validate` runs last for stack typing.
 */
import { MODE_CAPABILITIES, WASM_IMPORT_MODULE, type ExecutionMode, type HostImportName } from '../types.js';
import { sha256Hex } from '../crypto/canonical.js';
import { ANTSEED_RT_IMPORTS, allowedImportsForMode } from './abi.js';
import { wasmApi } from './sandbox-worker.js';

// ---------------------------------------------------------------------------
// Limits & errors
// ---------------------------------------------------------------------------

export const WASM_LIMITS = {
  maxTypes: 4096,
  maxTableElements: 1024,
  maxFunctions: 4096,
  /** Parameters plus declared locals. */
  maxLocalsPerFn: 256,
  maxGlobals: 256,
  maxDataSegments: 64,
  maxElemSegments: 64,
  /** `br_table` targets count too, so one instruction cannot hide megabytes. */
  maxTotalInstructions: 250_000,
} as const;

export const WASM_PAGE_BYTES = 65536;
export const RESERVED_EXPORT_PREFIX = '__antseed_';
export const ENTRY_EXPORT = 'antseed_handle_request';

export type WasmValidationReason =
  | 'MODULE_TOO_LARGE'
  | 'BAD_HEADER'
  | 'MALFORMED'
  | 'BAD_LEB128'
  | 'FORBIDDEN_SECTION'
  | 'SECTION_ORDER'
  | 'BAD_TYPE'
  | 'FORBIDDEN_IMPORT'
  | 'IMPORT_NOT_ALLOWED_IN_MODE'
  | 'IMPORT_SIGNATURE_MISMATCH'
  | 'TOO_MANY_FUNCTIONS'
  | 'BAD_TABLE'
  | 'BAD_MEMORY'
  | 'MEMORY_UNBOUNDED'
  | 'MEMORY_TOO_LARGE'
  | 'BAD_GLOBAL'
  | 'BAD_CONST_EXPR'
  | 'BAD_EXPORT'
  | 'RESERVED_EXPORT'
  | 'MISSING_EXPORT'
  | 'BAD_ELEMENT_SEGMENT'
  | 'BAD_DATA_SEGMENT'
  | 'TOO_MANY_LOCALS'
  | 'FORBIDDEN_OPCODE'
  | 'BAD_INSTRUCTION'
  | 'TOO_MANY_INSTRUCTIONS'
  | 'ENGINE_REJECTED';

export class WasmValidationError extends Error {
  override readonly name = 'WasmValidationError';
  constructor(readonly reason: WasmValidationReason, detail: string, readonly offset?: number) {
    super(`${reason}: ${detail}${offset === undefined ? '' : ` (at byte ${offset})`}`);
  }
}

export interface WasmValidationPolicy {
  executionMode: ExecutionMode;
  /** Both may only tighten the mode's limits. */
  maxWasmBytes?: number;
  maxMemoryPages?: number;
}

// ---------------------------------------------------------------------------
// Binary reader
// ---------------------------------------------------------------------------

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Bounded cursor over `bytes[pos, end)`. LEB128 follows the Wasm spec: at most
 * ceil(N/7) bytes and no value bits beyond N. Zero-padding inside that limit is
 * legal, and LLVM's linker emits it.
 */
export class WasmReader {
  constructor(readonly bytes: Uint8Array, public pos = 0, readonly end: number = bytes.length) {}

  get done(): boolean {
    return this.pos >= this.end;
  }

  fail(reason: WasmValidationReason, detail: string): never {
    throw new WasmValidationError(reason, detail, this.pos);
  }

  byte(): number {
    if (this.pos >= this.end) this.fail('MALFORMED', 'unexpected end');
    return this.bytes[this.pos++]!;
  }

  skip(count: number): void {
    if (count > this.end - this.pos) this.fail('MALFORMED', `need ${count} bytes, have ${this.end - this.pos}`);
    this.pos += count;
  }

  u32(): number {
    let result = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.lebByte();
      if (i === 4 && b > 0x0f) this.fail('BAD_LEB128', 'u32 is overlong or out of range');
      result += (b & 0x7f) * 2 ** (7 * i);
      if (b < 0x80) return result;
    }
    return this.fail('BAD_LEB128', 'u32 is overlong');
  }

  s32(): number {
    return Number(this.signed(32));
  }

  s64(): bigint {
    return this.signed(64);
  }

  private signed(bits: 32 | 64): bigint {
    const maxBytes = Math.ceil(bits / 7);
    let result = 0n;
    for (let i = 0; i < maxBytes; i++) {
      const b = this.lebByte();
      if (i === maxBytes - 1) {
        // The value bits past `bits` must all repeat the sign bit.
        const usedBits = bits - 7 * i;
        const top = (b & 0x7f) >> (usedBits - 1);
        if (b >= 0x80 || (top !== 0 && top !== 0x7f >> (usedBits - 1))) {
          this.fail('BAD_LEB128', `s${bits} is overlong or out of range`);
        }
      }
      result |= BigInt(b & 0x7f) << BigInt(7 * i);
      if (b < 0x80) return BigInt.asIntN(bits, BigInt.asIntN(7 * (i + 1), result));
    }
    return this.fail('BAD_LEB128', `s${bits} is overlong`);
  }

  private lebByte(): number {
    if (this.pos >= this.end) this.fail('BAD_LEB128', 'truncated LEB128');
    return this.bytes[this.pos++]!;
  }

  name(): string {
    const length = this.u32();
    const start = this.pos;
    this.skip(length);
    try {
      return strictUtf8.decode(this.bytes.subarray(start, this.pos));
    } catch {
      return this.fail('MALFORMED', 'name is not valid UTF-8');
    }
  }

  /** Reads `size` as a u32 and returns a cursor over exactly that many bytes. */
  sized(): WasmReader {
    const size = this.u32();
    const start = this.pos;
    this.skip(size);
    return new WasmReader(this.bytes, start, this.pos);
  }
}

// ---------------------------------------------------------------------------
// Instruction decoder (shared with the fuel rewriter)
// ---------------------------------------------------------------------------

export const OP = {
  UNREACHABLE: 0x00,
  BLOCK: 0x02,
  LOOP: 0x03,
  IF: 0x04,
  ELSE: 0x05,
  END: 0x0b,
  BR: 0x0c,
  BR_IF: 0x0d,
  BR_TABLE: 0x0e,
  RETURN: 0x0f,
  CALL: 0x10,
  CALL_INDIRECT: 0x11,
  MEMORY_GROW: 0x40,
} as const;

export interface WasmInstruction {
  op: number;
  start: number;
  end: number;
  /** Label, function, type, local or global index, if the opcode has one. */
  index: number;
  /** `br_table` labels, default last. */
  targets?: number[];
}

const VAL_TYPES: ReadonlySet<number> = new Set([0x7f, 0x7e, 0x7d, 0x7c]);
const EMPTY_BLOCK = 0x40;

/** Decodes one instruction, throwing on every opcode outside the MVP allowlist. */
export function decodeInstruction(r: WasmReader): WasmInstruction {
  const start = r.pos;
  const op = r.byte();
  let index = 0;
  let targets: number[] | undefined;

  if (op === OP.BLOCK || op === OP.LOOP || op === OP.IF) {
    const blockType = r.byte();
    if (blockType !== EMPTY_BLOCK && !VAL_TYPES.has(blockType)) {
      throw new WasmValidationError('BAD_INSTRUCTION', `block type 0x${blockType.toString(16)}`, start);
    }
  } else if (op === OP.BR_TABLE) {
    const count = r.u32();
    if (count > WASM_LIMITS.maxTotalInstructions) {
      throw new WasmValidationError('TOO_MANY_INSTRUCTIONS', `br_table with ${count} targets`, start);
    }
    targets = [];
    for (let i = 0; i <= count; i++) targets.push(r.u32());
  } else if (op === OP.CALL_INDIRECT) {
    index = r.u32();
    if (r.byte() !== 0) throw new WasmValidationError('BAD_INSTRUCTION', 'call_indirect table index', start);
  } else if (op === OP.BR || op === OP.BR_IF || op === OP.CALL || (op >= 0x20 && op <= 0x24)) {
    index = r.u32();
  } else if (op >= 0x28 && op <= 0x3e) {
    // The multi-memory proposal hides a memory index behind bit 6 of the alignment.
    if (r.u32() > 3) throw new WasmValidationError('BAD_INSTRUCTION', 'memory access alignment', start);
    r.u32();
  } else if (op === 0x3f || op === OP.MEMORY_GROW) {
    if (r.byte() !== 0) throw new WasmValidationError('BAD_INSTRUCTION', 'memory index', start);
  } else if (op === 0x41) {
    r.s32();
  } else if (op === 0x42) {
    r.s64();
  } else if (op === 0x43) {
    r.skip(4);
  } else if (op === 0x44) {
    r.skip(8);
  } else if (
    !(op <= OP.ELSE) && op !== OP.END && op !== OP.RETURN && op !== 0x1a && op !== 0x1b && !(op >= 0x45 && op <= 0xc4)
  ) {
    throw new WasmValidationError('FORBIDDEN_OPCODE', `0x${op.toString(16).padStart(2, '0')}`, start);
  }
  return { op, start, end: r.pos, index, ...(targets ? { targets } : {}) };
}

// ---------------------------------------------------------------------------
// Validated module
// ---------------------------------------------------------------------------

export interface WasmFuncType {
  params: readonly number[];
  results: readonly number[];
}

export interface WasmSection {
  id: number;
  start: number;
  end: number;
}

export interface WasmCodeBody {
  /** Local declarations: `bytes[localsStart, codeStart)`. */
  localsStart: number;
  codeStart: number;
  end: number;
  declaredLocals: number;
}

export interface ValidatedWasmModule {
  bytes: Uint8Array;
  sha256: string;
  executionMode: ExecutionMode;
  /** Non-custom sections in order. */
  sections: readonly WasmSection[];
  types: readonly WasmFuncType[];
  imports: readonly HostImportName[];
  /** Type index per function, imports first. */
  functionTypes: readonly number[];
  globalCount: number;
  exportCount: number;
  memory: { initial: number; max: number };
  bodies: readonly WasmCodeBody[];
  instructionCount: number;
}

const SECTION = {
  CUSTOM: 0, TYPE: 1, IMPORT: 2, FUNCTION: 3, TABLE: 4, MEMORY: 5, GLOBAL: 6, EXPORT: 7, ELEMENT: 9, CODE: 10, DATA: 11,
} as const;
const ALLOWED_SECTIONS: ReadonlySet<number> = new Set(Object.values(SECTION));

const VAL_TYPE_CODE = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c } as const;

class ModuleValidator {
  private readonly sections: WasmSection[] = [];
  private readonly types: WasmFuncType[] = [];
  private readonly imports: HostImportName[] = [];
  private readonly functionTypes: number[] = [];
  private readonly mutableGlobals: boolean[] = [];
  private readonly bodies: WasmCodeBody[] = [];
  private tableSize: number | undefined;
  private memory: { initial: number; max: number } | undefined;
  private exports = new Map<string, { kind: number; index: number }>();
  private instructionCount = 0;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly executionMode: ExecutionMode,
    private readonly maxMemoryPages: number,
  ) {}

  run(): ValidatedWasmModule {
    const r = new WasmReader(this.bytes);
    const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
    if (this.bytes.length < 8 || header.some((b, i) => this.bytes[i] !== b)) {
      r.fail('BAD_HEADER', 'expected \\0asm version 1');
    }
    r.skip(8);

    let lastId = 0;
    while (!r.done) {
      const at = r.pos;
      const id = r.byte();
      if (!ALLOWED_SECTIONS.has(id)) throw new WasmValidationError('FORBIDDEN_SECTION', `section ${id}`, at);
      const body = r.sized();
      if (id === SECTION.CUSTOM) {
        body.name();
        continue;
      }
      if (id <= lastId) throw new WasmValidationError('SECTION_ORDER', `section ${id} after ${lastId}`, at);
      lastId = id;
      this.sections.push({ id, start: body.pos, end: body.end });
      this.section(id, body);
      if (!body.done) body.fail('MALFORMED', `trailing bytes in section ${id}`);
    }
    this.finish();

    // Operand types are left to the engine; the checks above only track structure.
    if (!wasmApi.validate(this.bytes)) {
      throw new WasmValidationError('ENGINE_REJECTED', 'WebAssembly.validate returned false');
    }
    return {
      bytes: this.bytes,
      sha256: sha256Hex(this.bytes),
      executionMode: this.executionMode,
      sections: this.sections,
      types: this.types,
      imports: this.imports,
      functionTypes: this.functionTypes,
      globalCount: this.mutableGlobals.length,
      exportCount: this.exports.size,
      memory: this.memory!,
      bodies: this.bodies,
      instructionCount: this.instructionCount,
    };
  }

  private section(id: number, r: WasmReader): void {
    switch (id) {
      case SECTION.TYPE: return this.typeSection(r);
      case SECTION.IMPORT: return this.importSection(r);
      case SECTION.FUNCTION: return this.functionSection(r);
      case SECTION.TABLE: return this.tableSection(r);
      case SECTION.MEMORY: return this.memorySection(r);
      case SECTION.GLOBAL: return this.globalSection(r);
      case SECTION.EXPORT: return this.exportSection(r);
      case SECTION.ELEMENT: return this.elementSection(r);
      case SECTION.CODE: return this.codeSection(r);
      case SECTION.DATA: return this.dataSection(r);
    }
  }

  private valTypes(r: WasmReader, max: number): number[] {
    const count = r.u32();
    if (count > max) r.fail('BAD_TYPE', `${count} value types, at most ${max} allowed`);
    return Array.from({ length: count }, () => {
      const type = r.byte();
      if (!VAL_TYPES.has(type)) r.fail('BAD_TYPE', `value type 0x${type.toString(16)}`);
      return type;
    });
  }

  private typeSection(r: WasmReader): void {
    const count = r.u32();
    if (count > WASM_LIMITS.maxTypes) r.fail('BAD_TYPE', `${count} types`);
    for (let i = 0; i < count; i++) {
      if (r.byte() !== 0x60) r.fail('BAD_TYPE', 'only function types are allowed');
      this.types.push({ params: this.valTypes(r, WASM_LIMITS.maxLocalsPerFn), results: this.valTypes(r, 1) });
    }
  }

  private typeAt(r: WasmReader, index: number): WasmFuncType {
    return this.types[index] ?? r.fail('BAD_TYPE', `type index ${index} out of range`);
  }

  private importSection(r: WasmReader): void {
    const count = r.u32();
    const allowed = new Set<string>(allowedImportsForMode(this.executionMode));
    for (let i = 0; i < count; i++) {
      const module = r.name();
      const name = r.name();
      const spec = ANTSEED_RT_IMPORTS.get(name);
      if (r.byte() !== 0x00 || module !== WASM_IMPORT_MODULE || !spec) {
        return r.fail('FORBIDDEN_IMPORT', `${module}.${name}`);
      }
      if (!allowed.has(name)) r.fail('IMPORT_NOT_ALLOWED_IN_MODE', `${name} in ${this.executionMode}`);
      if (this.imports.includes(spec.name)) r.fail('FORBIDDEN_IMPORT', `duplicate import ${name}`);
      const typeIndex = r.u32();
      const type = this.typeAt(r, typeIndex);
      const want = (types: readonly (keyof typeof VAL_TYPE_CODE)[]): string =>
        types.map((t) => VAL_TYPE_CODE[t]).join();
      if (type.params.join() !== want(spec.params) || type.results.join() !== want(spec.results)) {
        r.fail('IMPORT_SIGNATURE_MISMATCH', name);
      }
      this.imports.push(spec.name);
      this.functionTypes.push(typeIndex);
    }
  }

  private functionSection(r: WasmReader): void {
    const count = r.u32();
    if (count + this.imports.length > WASM_LIMITS.maxFunctions) r.fail('TOO_MANY_FUNCTIONS', `${count} functions`);
    for (let i = 0; i < count; i++) {
      const typeIndex = r.u32();
      this.typeAt(r, typeIndex);
      this.functionTypes.push(typeIndex);
    }
  }

  private tableSection(r: WasmReader): void {
    const count = r.u32();
    if (count > 1) r.fail('BAD_TABLE', `${count} tables`);
    if (count === 0) return;
    if (r.byte() !== 0x70) r.fail('BAD_TABLE', 'only funcref tables are allowed');
    const flags = r.byte();
    if (flags > 1) r.fail('BAD_TABLE', `limits flags ${flags}`);
    const initial = r.u32();
    const max = flags === 1 ? r.u32() : initial; // nothing can grow it: table.grow is forbidden
    if (initial > max || max > WASM_LIMITS.maxTableElements) r.fail('BAD_TABLE', `limits ${initial}..${max}`);
    this.tableSize = initial;
  }

  private memorySection(r: WasmReader): void {
    const count = r.u32();
    if (count !== 1) r.fail('BAD_MEMORY', `${count} memories, exactly 1 required`);
    const flags = r.byte();
    if (flags === 0x00) r.fail('MEMORY_UNBOUNDED', 'memory needs an explicit maximum');
    if (flags !== 0x01) r.fail('BAD_MEMORY', `limits flags ${flags}`);
    const initial = r.u32();
    const max = r.u32();
    if (initial > max) r.fail('BAD_MEMORY', `initial ${initial} > max ${max}`);
    if (max > this.maxMemoryPages) r.fail('MEMORY_TOO_LARGE', `${max} pages, limit ${this.maxMemoryPages}`);
    this.memory = { initial, max };
  }

  /** `<type>.const value; end`. Returns the value for i32 constants. */
  private constExpr(r: WasmReader, type: number): number {
    const op = r.byte();
    let value = 0;
    if (op === 0x41 && type === 0x7f) value = r.s32();
    else if (op === 0x42 && type === 0x7e) r.s64();
    else if (op === 0x43 && type === 0x7d) r.skip(4);
    else if (op === 0x44 && type === 0x7c) r.skip(8);
    else r.fail('BAD_CONST_EXPR', `opcode 0x${op.toString(16)}`);
    if (r.byte() !== OP.END) r.fail('BAD_CONST_EXPR', 'more than one instruction');
    return value;
  }

  private globalSection(r: WasmReader): void {
    const count = r.u32();
    if (count > WASM_LIMITS.maxGlobals) r.fail('BAD_GLOBAL', `${count} globals`);
    for (let i = 0; i < count; i++) {
      const type = r.byte();
      const mutability = r.byte();
      if (!VAL_TYPES.has(type) || mutability > 1) r.fail('BAD_GLOBAL', `type 0x${type.toString(16)}/${mutability}`);
      this.constExpr(r, type);
      this.mutableGlobals.push(mutability === 1);
    }
  }

  private exportSection(r: WasmReader): void {
    const count = r.u32();
    for (let i = 0; i < count; i++) {
      const name = r.name();
      const kind = r.byte();
      const index = r.u32();
      if (name.startsWith(RESERVED_EXPORT_PREFIX)) r.fail('RESERVED_EXPORT', name);
      if (this.exports.has(name)) r.fail('BAD_EXPORT', `duplicate export ${name}`);
      // SPEC 5.1: a guest exports these two names and nothing else.
      if (name !== 'memory' && name !== ENTRY_EXPORT) r.fail('BAD_EXPORT', `unexpected export ${name}`);
      this.exports.set(name, { kind, index });
    }
  }

  private elementSection(r: WasmReader): void {
    const count = r.u32();
    if (count > WASM_LIMITS.maxElemSegments) r.fail('BAD_ELEMENT_SEGMENT', `${count} segments`);
    for (let i = 0; i < count; i++) {
      const flags = r.u32();
      if (flags !== 0) r.fail('BAD_ELEMENT_SEGMENT', `flags ${flags}, only active table-0 segments are allowed`);
      if (this.tableSize === undefined) return r.fail('BAD_ELEMENT_SEGMENT', 'no table');
      const offset = this.constExpr(r, 0x7f) >>> 0;
      const length = r.u32();
      if (offset + length > this.tableSize) r.fail('BAD_ELEMENT_SEGMENT', 'outside the table');
      for (let j = 0; j < length; j++) {
        const index = r.u32();
        if (index >= this.functionTypes.length) r.fail('BAD_ELEMENT_SEGMENT', `function index ${index}`);
      }
    }
  }

  private dataSection(r: WasmReader): void {
    const count = r.u32();
    if (count > WASM_LIMITS.maxDataSegments) r.fail('BAD_DATA_SEGMENT', `${count} segments`);
    for (let i = 0; i < count; i++) {
      const flags = r.u32();
      if (flags !== 0) r.fail('BAD_DATA_SEGMENT', `flags ${flags}, only active memory-0 segments are allowed`);
      const offset = this.constExpr(r, 0x7f) >>> 0;
      const length = r.u32();
      r.skip(length);
      if (offset + length > (this.memory?.initial ?? 0) * WASM_PAGE_BYTES) {
        r.fail('BAD_DATA_SEGMENT', 'outside the initial memory');
      }
    }
  }

  private codeSection(r: WasmReader): void {
    const count = r.u32();
    const defined = this.functionTypes.length - this.imports.length;
    if (count !== defined) r.fail('MALFORMED', `${count} bodies for ${defined} functions`);
    for (let i = 0; i < count; i++) {
      const type = this.types[this.functionTypes[this.imports.length + i]!]!;
      this.functionBody(r.sized(), type);
    }
  }

  private functionBody(r: WasmReader, type: WasmFuncType): void {
    const localsStart = r.pos;
    const groups = r.u32();
    let locals = type.params.length;
    for (let i = 0; i < groups; i++) {
      // Checked per group, so neither huge counts nor many groups get expanded.
      locals += r.u32();
      if (locals > WASM_LIMITS.maxLocalsPerFn) r.fail('TOO_MANY_LOCALS', `${locals} locals`);
      const valType = r.byte();
      if (!VAL_TYPES.has(valType)) r.fail('BAD_TYPE', `local type 0x${valType.toString(16)}`);
    }
    const codeStart = r.pos;

    /** Open blocks; true while an `if` can still take its `else`. */
    const blocks: boolean[] = [];
    for (;;) {
      const instr = decodeInstruction(r);
      this.instructionCount += 1 + (instr.targets?.length ?? 0);
      if (this.instructionCount > WASM_LIMITS.maxTotalInstructions) {
        r.fail('TOO_MANY_INSTRUCTIONS', `more than ${WASM_LIMITS.maxTotalInstructions}`);
      }
      this.checkIndices(r, instr, locals, blocks.length);
      if (instr.op === OP.BLOCK || instr.op === OP.LOOP) blocks.push(false);
      else if (instr.op === OP.IF) blocks.push(true);
      else if (instr.op === OP.ELSE) {
        if (blocks.pop() !== true) r.fail('BAD_INSTRUCTION', 'else without if');
        blocks.push(false);
      } else if (instr.op === OP.END) {
        if (blocks.length === 0) break;
        blocks.pop();
      }
    }
    if (!r.done) r.fail('MALFORMED', 'code after the final end');
    this.bodies.push({ localsStart, codeStart, end: r.end, declaredLocals: locals - type.params.length });
  }

  /** Bounds against the original counts keep injected functions and globals out of reach. */
  private checkIndices(r: WasmReader, instr: WasmInstruction, locals: number, depth: number): void {
    const { op, index } = instr;
    const bad = (what: string): never => {
      throw new WasmValidationError('BAD_INSTRUCTION', `${what} ${index} out of range`, instr.start);
    };
    if (op === OP.BR || op === OP.BR_IF) {
      if (index > depth) bad('label');
    } else if (instr.targets) {
      if (instr.targets.some((t) => t > depth)) bad('br_table label');
    } else if (op === OP.CALL) {
      if (index >= this.functionTypes.length) bad('function');
    } else if (op === OP.CALL_INDIRECT) {
      if (this.tableSize === undefined) r.fail('BAD_INSTRUCTION', 'call_indirect without a table');
      if (index >= this.types.length) bad('type');
    } else if (op >= 0x20 && op <= 0x22) {
      if (index >= locals) bad('local');
    } else if (op === 0x23 || op === 0x24) {
      if (index >= this.mutableGlobals.length) bad('global');
      if (op === 0x24 && !this.mutableGlobals[index]) bad('immutable global');
    }
  }

  private finish(): void {
    const fail = (reason: WasmValidationReason, detail: string): never => {
      throw new WasmValidationError(reason, detail);
    };
    if (this.functionTypes.length - this.imports.length !== this.bodies.length) {
      fail('MALFORMED', 'function section without matching code section');
    }
    if (!this.memory) fail('BAD_MEMORY', 'the module defines no memory');
    const memory = this.exports.get('memory') ?? fail('MISSING_EXPORT', 'memory');
    if (memory.kind !== 0x02 || memory.index !== 0) fail('BAD_EXPORT', 'memory must export memory 0');
    const entry = this.exports.get(ENTRY_EXPORT) ?? fail('MISSING_EXPORT', ENTRY_EXPORT);
    const type = entry.kind === 0x00 && entry.index >= this.imports.length
      ? this.types[this.functionTypes[entry.index] ?? -1]
      : undefined;
    if (!type || type.params.length !== 0 || type.results.join() !== String(0x7f)) {
      fail('BAD_EXPORT', `${ENTRY_EXPORT} must be a defined function of type () -> i32`);
    }
  }
}

function tightened(value: number | undefined, cap: number, label: string): number {
  if (value === undefined) return cap;
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative integer`);
  return Math.min(value, cap);
}

/** Throws `WasmValidationError` unless the module satisfies every static rule. */
export function validateWasmModule(rawBytes: Uint8Array, policy: WasmValidationPolicy): ValidatedWasmModule {
  const capability = MODE_CAPABILITIES[policy.executionMode];
  const maxWasmBytes = tightened(policy.maxWasmBytes, capability.maxWasmBytes, 'maxWasmBytes');
  const maxMemoryPages = tightened(policy.maxMemoryPages, capability.maxMemoryPages, 'maxMemoryPages');
  if (rawBytes.length > maxWasmBytes) {
    throw new WasmValidationError('MODULE_TOO_LARGE', `${rawBytes.length} bytes, limit ${maxWasmBytes}`);
  }
  // Private copy: the caller must not be able to change the bytes after the check.
  return new ModuleValidator(Uint8Array.from(rawBytes), policy.executionMode, maxMemoryPages).run();
}
