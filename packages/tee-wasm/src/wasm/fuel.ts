/**
 * Zero-nesting fuel and call-depth rewriter (SPEC section 5.4).
 *
 * Everything is appended (types, functions, globals, exports) and the inserted
 * code opens no blocks, so no existing index and no `br` depth changes.
 *
 * Costs are instruction counts. A charge point pays for the straight-line code
 * up to and including the next charge point, before that code runs.
 */
import { MODE_CAPABILITIES } from '../types.js';
import { MAX_CALL_DEPTH, wasmApi } from './sandbox-worker.js';
import {
  OP,
  WasmReader,
  decodeInstruction,
  validateWasmModule,
  type ValidatedWasmModule,
  type WasmInstruction,
  type WasmValidationPolicy,
} from './validator.js';

export const MEMORY_GROW_FUEL = 10_000;
export const FUEL_EXPORT = '__antseed_fuel_remaining';
export const DEPTH_EXPORT = '__antseed_depth_get';

export interface InstrumentedWasmModule {
  readonly instrumentedBytes: Uint8Array;
  readonly maxFuel: bigint;
  readonly validated: ValidatedWasmModule;
}

const I32 = 0x7f;
const I64 = 0x7e;

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

export function encodeU32(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  do {
    const low = rest % 128;
    rest = Math.floor(rest / 128);
    out.push(rest > 0 ? low | 0x80 : low);
  } while (rest > 0);
  return out;
}

export function encodeS64(value: bigint): number[] {
  const out: number[] = [];
  let rest = value;
  for (;;) {
    const low = Number(rest & 0x7fn);
    rest >>= 7n;
    if ((rest === 0n && low < 0x40) || (rest === -1n && low >= 0x40)) {
      out.push(low);
      return out;
    }
    out.push(low | 0x80);
  }
}

const utf8Name = (name: string): number[] => {
  const bytes = Buffer.from(name, 'utf8');
  return [...encodeU32(bytes.length), ...bytes];
};

const i64Const = (value: bigint | number): number[] => [0x42, ...encodeS64(BigInt(value))];
const call = (index: number): number[] => [OP.CALL, ...encodeU32(index)];

// ---------------------------------------------------------------------------
// Injected definitions
// ---------------------------------------------------------------------------

/** Allocates appended types and functions. */
class Injector {
  readonly newTypes: number[][] = [];
  readonly newFunctionTypes: number[] = [];
  readonly newBodies: number[][] = [];
  private readonly typeIndices = new Map<string, number>();
  private readonly firstFunction: number;

  constructor(private readonly module: ValidatedWasmModule) {
    module.types.forEach((type, i) => {
      const key = `${type.params.join()}>${type.results.join()}`;
      if (!this.typeIndices.has(key)) this.typeIndices.set(key, i);
    });
    this.firstFunction = module.functionTypes.length;
  }

  private typeIndex(params: readonly number[], results: readonly number[]): number {
    const key = `${params.join()}>${results.join()}`;
    let index = this.typeIndices.get(key);
    if (index === undefined) {
      index = this.module.types.length + this.newTypes.length;
      this.newTypes.push([0x60, params.length, ...params, results.length, ...results]);
      this.typeIndices.set(key, index);
    }
    return index;
  }

  /** `code` excludes the final `end`; the function declares no locals. */
  addFunction(params: readonly number[], results: readonly number[], code: readonly number[]): number {
    this.newFunctionTypes.push(this.typeIndex(params, results));
    this.newBodies.push([0x00, ...code, OP.END]);
    return this.firstFunction + this.newBodies.length - 1;
  }
}

interface Helpers {
  chargeFuel: number;
  enterFn: number;
  exitFn: number;
  /** `(i32) -> i32` identity that also leaves the function when the value is non-zero. */
  exitIf(): number;
  /** The same for a `br_table` selector, given which targets leave the function. */
  exitTable(leaves: readonly boolean[]): number;
}

function injectHelpers(inject: Injector, fuelGlobal: number, depthGlobal: number): Helpers & { fuelGet: number; depthGet: number } {
  const get = (global: number): number[] => [0x23, ...encodeU32(global)];
  const set = (global: number): number[] => [0x24, ...encodeU32(global)];
  const trapIf = [OP.IF, 0x40, OP.UNREACHABLE, OP.END];
  // $G_FUEL -= local0; if ($G_FUEL < 0) unreachable. Every charge is positive
  // and a negative balance traps at once, so the subtraction cannot wrap.
  const charge = [
    ...get(fuelGlobal), 0x20, 0x00, 0x7d, ...set(fuelGlobal), // i64.sub
    ...get(fuelGlobal), ...i64Const(0), 0x53, ...trapIf, // i64.lt_s
  ];
  const leave = [...get(depthGlobal), 0x41, 0x01, 0x6b, ...set(depthGlobal)]; // i32.sub

  const chargeFuel = inject.addFunction([I64], [], charge);
  const enterFn = inject.addFunction([I64], [], [
    ...get(depthGlobal), 0x41, 0x01, 0x6a, ...set(depthGlobal), // i32.add
    ...get(depthGlobal), 0x41, ...encodeS64(BigInt(MAX_CALL_DEPTH)), 0x4a, ...trapIf, // i32.gt_s
    ...charge,
  ]);
  const exitFn = inject.addFunction([], [], leave);
  const fuelGet = inject.addFunction([], [I64], get(fuelGlobal));
  const depthGet = inject.addFunction([], [I32], get(depthGlobal));

  let exitIf: number | undefined;
  return {
    chargeFuel,
    enterFn,
    exitFn,
    fuelGet,
    depthGet,
    exitIf: () => (exitIf ??= inject.addFunction([I32], [I32], [
      0x20, 0x00, OP.IF, 0x40, ...leave, OP.END, 0x20, 0x00,
    ])),
    exitTable: (leaves) => inject.addFunction([I32], [I32], [
      OP.BLOCK, 0x40, OP.BLOCK, 0x40,
      0x20, 0x00, OP.BR_TABLE, ...encodeU32(leaves.length - 1), ...leaves.map((l) => (l ? 0 : 1)),
      OP.END, ...leave, OP.END, 0x20, 0x00,
    ]),
  };
}

// ---------------------------------------------------------------------------
// Body rewriting
// ---------------------------------------------------------------------------

/** Growable byte buffer; bodies can hold hundreds of kilobytes. */
class ByteSink {
  private readonly parts: Uint8Array[] = [];
  length = 0;

  push(part: Uint8Array | readonly number[]): void {
    const bytes = part instanceof Uint8Array ? part : Uint8Array.from(part);
    this.parts.push(bytes);
    this.length += bytes.length;
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const part of this.parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}

const isChargePoint = (op: number): boolean =>
  op === OP.LOOP || op === OP.IF || op === OP.ELSE || op === OP.END;

function rewriteBody(module: ValidatedWasmModule, bodyIndex: number, helpers: Helpers): Uint8Array {
  const body = module.bodies[bodyIndex]!;
  const reader = new WasmReader(module.bytes, body.codeStart, body.end);
  const code: WasmInstruction[] = [];
  while (!reader.done) code.push(decodeInstruction(reader));

  // segmentCost[i]: instructions from i up to and including the next charge point.
  const segmentCost = new Array<number>(code.length + 1).fill(0);
  for (let i = code.length - 1; i >= 0; i--) {
    segmentCost[i] = 1 + (isChargePoint(code[i]!.op) ? 0 : segmentCost[i + 1]!);
  }

  const out = new ByteSink();
  out.push(module.bytes.subarray(body.localsStart, body.codeStart));
  // Entry also pays for zeroing the declared locals.
  out.push([...i64Const(segmentCost[0]! + body.declaredLocals), ...call(helpers.enterFn)]);

  let depth = 0;
  code.forEach((instr, i) => {
    const { op } = instr;
    const isFinalEnd = op === OP.END && depth === 0;

    if (op === OP.MEMORY_GROW) out.push([...i64Const(MEMORY_GROW_FUEL), ...call(helpers.chargeFuel)]);
    // Leaving the function. A branch to the outermost label returns too, and
    // jumps over the final exit below, so it needs its own.
    else if (op === OP.RETURN || isFinalEnd || (op === OP.BR && instr.index === depth)) out.push(call(helpers.exitFn));
    else if (op === OP.BR_IF && instr.index === depth) out.push(call(helpers.exitIf()));
    else if (instr.targets?.includes(depth)) out.push(call(helpers.exitTable(instr.targets.map((t) => t === depth))));

    out.push(module.bytes.subarray(instr.start, instr.end));

    if (op === OP.BLOCK || op === OP.LOOP || op === OP.IF) depth++;
    else if (op === OP.END) depth--;
    if (isChargePoint(op) && !isFinalEnd) {
      out.push([...i64Const(segmentCost[i + 1]!), ...call(helpers.chargeFuel)]);
    }
  });
  return out.bytes();
}

// ---------------------------------------------------------------------------
// Module rewriting
// ---------------------------------------------------------------------------

const SECTION_GLOBAL = 6;

export function instrumentWasmFuel(validated: ValidatedWasmModule, maxFuel: bigint): InstrumentedWasmModule {
  const cap = MODE_CAPABILITIES[validated.executionMode].maxFuel;
  if (typeof maxFuel !== 'bigint' || maxFuel <= 0n || maxFuel > cap) {
    throw new RangeError(`maxFuel must be in 1..${cap} for ${validated.executionMode}`);
  }

  const fuelGlobal = validated.globalCount;
  const depthGlobal = fuelGlobal + 1;
  const inject = new Injector(validated);
  const helpers = injectHelpers(inject, fuelGlobal, depthGlobal);
  // First, because it may still add helper functions.
  const bodies = validated.bodies.map((_, i) => rewriteBody(validated, i, helpers));
  const injectedBodies = inject.newBodies.map((b) => Uint8Array.from(b));

  const appended = new Map<number, { count: number; bytes: number[] }>([
    [1, { count: inject.newTypes.length, bytes: inject.newTypes.flat() }],
    [3, { count: inject.newFunctionTypes.length, bytes: inject.newFunctionTypes.flatMap(encodeU32) }],
    [SECTION_GLOBAL, {
      count: 2,
      bytes: [I64, 0x01, ...i64Const(maxFuel), OP.END, I32, 0x01, 0x41, 0x00, OP.END],
    }],
    [7, {
      count: 2,
      bytes: [
        ...utf8Name(FUEL_EXPORT), 0x00, ...encodeU32(helpers.fuelGet),
        ...utf8Name(DEPTH_EXPORT), 0x00, ...encodeU32(helpers.depthGet),
      ],
    }],
  ]);

  const out = new ByteSink();
  out.push(validated.bytes.subarray(0, 8));
  const emit = (id: number, ...parts: Array<Uint8Array | number[]>): void => {
    const size = parts.reduce((sum, part) => sum + part.length, 0);
    out.push([id, ...encodeU32(size)]);
    for (const part of parts) out.push(part);
  };

  // Custom sections were dropped by the validator: the engine must not see them.
  const sections = validated.sections.map((s) => ({ ...s }));
  if (!sections.some((s) => s.id === SECTION_GLOBAL)) {
    const at = sections.findIndex((s) => s.id > SECTION_GLOBAL);
    sections.splice(at, 0, { id: SECTION_GLOBAL, start: 0, end: 0 });
  }
  for (const section of sections) {
    if (section.id === 10) {
      const all = [...bodies, ...injectedBodies];
      emit(10, encodeU32(all.length), ...all.flatMap((b) => [encodeU32(b.length), b]));
      continue;
    }
    const extra = appended.get(section.id);
    if (!extra) {
      emit(section.id, validated.bytes.subarray(section.start, section.end));
      continue;
    }
    const reader = new WasmReader(validated.bytes, section.start, section.end);
    const count = section.start === section.end ? 0 : reader.u32();
    emit(
      section.id,
      encodeU32(count + extra.count),
      validated.bytes.subarray(reader.pos, section.end),
      extra.bytes,
    );
  }

  const instrumentedBytes = out.bytes();
  if (!wasmApi.validate(instrumentedBytes)) {
    throw new Error('fuel rewriter produced an invalid module');
  }
  return { instrumentedBytes, maxFuel, validated };
}

export function validateAndInstrumentWasm(
  rawBytes: Uint8Array,
  policy: WasmValidationPolicy,
  maxFuel: bigint,
): InstrumentedWasmModule {
  return instrumentWasmFuel(validateWasmModule(rawBytes, policy), maxFuel);
}
