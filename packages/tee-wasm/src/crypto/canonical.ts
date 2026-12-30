/**
 * Canonical encodings (SPEC sections 1 & 3.1): duplicate-key-rejecting JSON
 * parser, JCS-compatible serialisation, big-endian packing and hashes.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { keccak_256 } from '@noble/hashes/sha3';

// ---------------------------------------------------------------------------
// Strict JSON parser
// ---------------------------------------------------------------------------

export class DuplicateJsonKeyError extends Error {
  override readonly name = 'DuplicateJsonKeyError';
  constructor(readonly key: string, readonly offset: number) {
    super(`duplicate JSON object key ${JSON.stringify(key)} at offset ${offset}`);
  }
}

/** Bounds recursion so hostile nesting fails as a syntax error, not a stack overflow. */
const MAX_JSON_DEPTH = 256;

const NUMBER_RE = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const HEX4_RE = /^[0-9a-fA-F]{4}$/;
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
};

class StrictJsonParser {
  private pos = 0;

  constructor(private readonly src: string) {}

  parseDocument(): unknown {
    const value = this.parseValue(0);
    this.skipWhitespace();
    if (this.pos !== this.src.length) this.fail('trailing data after JSON value');
    return value;
  }

  private fail(reason: string): never {
    throw new SyntaxError(`invalid JSON: ${reason} at offset ${this.pos}`);
  }

  private skipWhitespace(): void {
    for (;;) {
      const c = this.src.charCodeAt(this.pos);
      if (c !== 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09) return;
      this.pos++;
    }
  }

  private parseValue(depth: number): unknown {
    if (depth > MAX_JSON_DEPTH) this.fail('nesting too deep');
    this.skipWhitespace();
    switch (this.src[this.pos]) {
      case '{': return this.parseObject(depth);
      case '[': return this.parseArray(depth);
      case '"': return this.parseString();
      case 't': return this.parseLiteral('true', true);
      case 'f': return this.parseLiteral('false', false);
      case 'n': return this.parseLiteral('null', null);
      case undefined: return this.fail('unexpected end of input');
      default: return this.parseNumber();
    }
  }

  private parseLiteral<T>(text: string, value: T): T {
    if (!this.src.startsWith(text, this.pos)) this.fail('unexpected token');
    this.pos += text.length;
    return value;
  }

  private parseNumber(): number {
    NUMBER_RE.lastIndex = this.pos;
    const match = NUMBER_RE.exec(this.src);
    if (!match) this.fail('unexpected token');
    const value = Number(match[0]);
    if (!Number.isFinite(value)) this.fail('number out of range');
    this.pos += match[0].length;
    return value;
  }

  private parseString(): string {
    this.pos++; // opening quote
    let out = '';
    let runStart = this.pos;
    for (;;) {
      const c = this.src.charCodeAt(this.pos);
      if (Number.isNaN(c)) this.fail('unterminated string');
      if (c < 0x20) this.fail('unescaped control character');
      if (c === 0x22) {
        out += this.src.slice(runStart, this.pos++);
        return out;
      }
      if (c !== 0x5c) {
        this.pos++;
        continue;
      }
      out += this.src.slice(runStart, this.pos++);
      const esc = this.src[this.pos] ?? '';
      if (esc === 'u') {
        const hex = this.src.slice(this.pos + 1, this.pos + 5);
        if (!HEX4_RE.test(hex)) this.fail('malformed unicode escape');
        out += String.fromCharCode(Number.parseInt(hex, 16));
        this.pos += 5;
      } else {
        const simple = Object.hasOwn(SIMPLE_ESCAPES, esc) ? SIMPLE_ESCAPES[esc] : undefined;
        if (simple === undefined) this.fail('malformed escape');
        out += simple;
        this.pos++;
      }
      runStart = this.pos;
    }
  }

  private parseArray(depth: number): unknown[] {
    this.pos++;
    const out: unknown[] = [];
    this.skipWhitespace();
    if (this.src[this.pos] === ']') {
      this.pos++;
      return out;
    }
    for (;;) {
      out.push(this.parseValue(depth + 1));
      this.skipWhitespace();
      const c = this.src[this.pos];
      if (c !== ',' && c !== ']') this.fail("expected ',' or ']'");
      this.pos++;
      if (c === ']') return out;
    }
  }

  private parseObject(depth: number): Record<string, unknown> {
    this.pos++;
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.skipWhitespace();
    if (this.src[this.pos] === '}') {
      this.pos++;
      return out;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.src[this.pos] !== '"') this.fail('expected object key');
      const keyOffset = this.pos;
      const key = this.parseString(); // unescaped, so "a" and "\u0061" collide
      if (seen.has(key)) throw new DuplicateJsonKeyError(key, keyOffset);
      seen.add(key);
      this.skipWhitespace();
      if (this.src[this.pos] !== ':') this.fail("expected ':'");
      this.pos++;
      // defineProperty keeps "__proto__" an ordinary own key, as JSON.parse does.
      Object.defineProperty(out, key, {
        value: this.parseValue(depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      this.skipWhitespace();
      const c = this.src[this.pos];
      if (c !== ',' && c !== '}') this.fail("expected ',' or '}'");
      this.pos++;
      if (c === '}') return out;
    }
  }
}

/** Parses JSON, throwing on invalid syntax or duplicate keys at any depth. */
export function parseJsonStrict<T = unknown>(input: string): T {
  return new StrictJsonParser(input).parseDocument() as T;
}

/** Strict UTF-8 decode (invalid sequences and BOMs are not silently rewritten) + strict JSON. */
export function parseJsonBytesStrict<T = unknown>(input: Uint8Array): T {
  return parseJsonStrict<T>(utf8Decode(input));
}

// ---------------------------------------------------------------------------
// JCS-compatible canonical JSON
// ---------------------------------------------------------------------------

/**
 * Compact JSON with recursively UTF-16-sorted keys. `undefined` object
 * properties are omitted; anything without an unambiguous JSON form throws.
 *
 * Every property is read once and must be a plain value. A getter could answer
 * differently next time, so that what was signed is not what is used.
 */
export function canonicalJcs(value: unknown): string {
  return serializeJcs(value, new WeakSet());
}

/** `ancestors` holds the objects being serialised right now, so only a real cycle is refused, not a shared value. */
function serializeJcs(value: unknown, ancestors: WeakSet<object>): string {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonicalJcs: non-finite number');
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw new TypeError(`canonicalJcs: unsupported type ${typeof value}`);
  }
  if (value === null) return 'null';
  if (ancestors.has(value)) throw new TypeError('canonicalJcs: cyclic structure');
  ancestors.add(value);
  const parts: string[] = [];
  if (Array.isArray(value)) {
    const { length } = value;
    for (let i = 0; i < length; i++) parts.push(serializeJcs(readDataProperty(value, String(i)), ancestors));
    ancestors.delete(value);
    return `[${parts.join(',')}]`;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError('canonicalJcs: only plain objects are supported');
  }
  for (const key of Object.keys(value).sort()) {
    const property = readDataProperty(value, key);
    if (property !== undefined) parts.push(`${JSON.stringify(key)}:${serializeJcs(property, ancestors)}`);
  }
  ancestors.delete(value);
  return `{${parts.join(',')}}`;
}

/** `undefined` for a missing one, such as a hole in an array. */
function readDataProperty(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor && !Object.hasOwn(descriptor, 'value')) throw new TypeError('canonicalJcs: accessor properties are not supported');
  return descriptor?.value;
}

// ---------------------------------------------------------------------------
// Byte helpers (all integers big-endian)
// ---------------------------------------------------------------------------

function assertUint(value: number, max: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${label}: ${value} out of range`);
  }
}

export function u8(value: number): Buffer {
  assertUint(value, 0xff, 'u8');
  return Buffer.of(value);
}

export function u16be(value: number): Buffer {
  assertUint(value, 0xffff, 'u16be');
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}

export function u32be(value: number): Buffer {
  assertUint(value, 0xffff_ffff, 'u32be');
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

export function u64be(value: number | bigint): Buffer {
  if (typeof value === 'number') assertUint(value, Number.MAX_SAFE_INTEGER, 'u64be');
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value)); // throws on negative / > 2^64-1
  return out;
}

export function concatBytes(...parts: readonly Uint8Array[]): Buffer {
  return Buffer.concat(parts);
}

export function utf8Bytes(text: string): Buffer {
  return Buffer.from(text, 'utf8');
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function utf8Decode(bytes: Uint8Array): string {
  return strictUtf8.decode(bytes);
}

/** `u32be(utf8Len(text)) || utf8(text)` */
export function lengthPrefixedUtf8(text: string): Buffer {
  const bytes = utf8Bytes(text);
  return concatBytes(u32be(bytes.length), bytes);
}

const LOWER_HEX_RE = /^(?:[0-9a-f]{2})*$/;

/** Decodes canonical (lowercase, no `0x`) hex, optionally enforcing the byte length. */
export function hexToBytes(hex: string, expectedLength?: number): Buffer {
  if (typeof hex !== 'string' || !LOWER_HEX_RE.test(hex)) {
    throw new TypeError('hexToBytes: expected lowercase hex without 0x prefix');
  }
  if (expectedLength !== undefined && hex.length !== expectedLength * 2) {
    throw new RangeError(`hexToBytes: expected ${expectedLength} bytes, got ${hex.length / 2}`);
  }
  return Buffer.from(hex, 'hex');
}

export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

/** Decodes canonical padded base64; Node's lenient decoder would accept many aliases. */
export function base64ToBytes(b64: string, expectedLength?: number): Buffer {
  if (typeof b64 !== 'string') throw new TypeError('base64ToBytes: expected a string');
  const out = Buffer.from(b64, 'base64');
  if (out.toString('base64') !== b64) throw new TypeError('base64ToBytes: non-canonical base64');
  if (expectedLength !== undefined && out.length !== expectedLength) {
    throw new RangeError(`base64ToBytes: expected ${expectedLength} bytes, got ${out.length}`);
  }
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Hashes
// ---------------------------------------------------------------------------

export function sha256(data: Uint8Array): Buffer {
  return createHash('sha256').update(data).digest();
}
export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}
export function sha384(data: Uint8Array): Buffer {
  return createHash('sha384').update(data).digest();
}
export function sha384Hex(data: Uint8Array): string {
  return createHash('sha384').update(data).digest('hex');
}
export function sha512(data: Uint8Array): Buffer {
  return createHash('sha512').update(data).digest();
}
export function keccak256(data: Uint8Array): Buffer {
  return Buffer.from(keccak_256(data));
}
export function keccak256Hex0x(data: Uint8Array): string {
  return `0x${keccak256(data).toString('hex')}`;
}

/** `SHA-256(utf8(canonicalJcs(value)))` as lowercase hex. */
export function sha256JcsHex(value: unknown): string {
  return sha256Hex(utf8Bytes(canonicalJcs(value)));
}
