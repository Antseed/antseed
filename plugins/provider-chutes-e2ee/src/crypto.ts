import crypto, { createCipheriv, createDecipheriv, createPublicKey, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

/**
 * Chutes' end-to-end encryption, byte for byte as in chutesai/chutes-e2ee-transport and
 * Dstack-TEE/private-ai-gateway@6f5a0d9. A message is `ML-KEM-768 ciphertext ‖ nonce ‖ ChaCha20-Poly1305
 * (gzip(JSON)) ‖ tag`, under a key derived by HKDF-SHA256 from the encapsulated secret.
 */

export const MLKEM768_PUBKEY_BYTES = 1184;
export const MLKEM768_CT_BYTES = 1088;
export const CHACHA_NONCE_BYTES = 12;
export const CHACHA_TAG_BYTES = 16;
/** The DER SubjectPublicKeyInfo header of an ML-KEM-768 key (OID 2.16.840.1.101.3.4.4.2); the raw key follows it. */
export const MLKEM768_SPKI_PREFIX = Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex');
export const INFO_REQ = Buffer.from('e2e-req-v1');
export const INFO_RESP = Buffer.from('e2e-resp-v1');
export const INFO_STREAM = Buffer.from('e2e-stream-v1');
export const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export const MAX_SSE_LINE_BYTES = 4 * 1024 * 1024;

/** Node's ML-KEM functions, which the repository's @types/node does not declare yet. */
const mlKem = crypto as unknown as {
  encapsulate?(key: KeyObject): { sharedKey: Buffer; ciphertext: Buffer };
  decapsulate?(key: KeyObject, ciphertext: Uint8Array): Buffer;
  generateKeyPairSync(type: 'ml-kem-768'): { publicKey: KeyObject; privateKey: KeyObject };
};

let mlKemWorks: boolean | undefined;

/**
 * Throws when this Node.js has no working ML-KEM (added in 24.7), so a seller fails at start instead of at every
 * request. It makes one key pair, once: a build whose OpenSSL lacks the algorithm has the functions all the same.
 */
export function assertMlKemSupported(): void {
  mlKemWorks ??= probeMlKem();
  if (!mlKemWorks) throw new Error(`The chutes-e2ee plugin needs ML-KEM from Node.js 24.7 or later (this is ${process.version})`);
}

function probeMlKem(): boolean {
  if (!mlKem.encapsulate || !mlKem.decapsulate) return false;
  try {
    mlKem.generateKeyPairSync('ml-kem-768');
    return true;
  } catch {
    return false;
  }
}

export function generateMlKem768KeyPair(): { publicKey: KeyObject; privateKey: KeyObject } {
  return mlKem.generateKeyPairSync('ml-kem-768');
}

/** Decode standard, padded base64, refusing anything `Buffer.from` would skip or repair. */
function decodeBase64(value: string, what: string): Buffer {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 0 || bytes.toString('base64') !== value) throw new Error(`${what} is not standard base64`);
  return bytes;
}

export function mlkem768PublicKeyFromRaw(raw: Uint8Array): KeyObject {
  if (raw.length !== MLKEM768_PUBKEY_BYTES) {
    throw new Error(`An ML-KEM-768 public key is ${MLKEM768_PUBKEY_BYTES} bytes, not ${raw.length}`);
  }
  return createPublicKey({ key: Buffer.concat([MLKEM768_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

export function rawPublicKeyFromMlKem768(pubKey: KeyObject): Buffer {
  const der = pubKey.export({ format: 'der', type: 'spki' });
  const prefix = MLKEM768_SPKI_PREFIX.length;
  if (der.length !== prefix + MLKEM768_PUBKEY_BYTES || !der.subarray(0, prefix).equals(MLKEM768_SPKI_PREFIX)) {
    throw new Error('Not an ML-KEM-768 public key');
  }
  return der.subarray(prefix);
}

export function deriveE2eeKey(sharedSecret: Uint8Array, mlkemCt: Uint8Array, info: Uint8Array): Buffer {
  return Buffer.from(hkdfSync('sha256', sharedSecret, mlkemCt.subarray(0, 16), info, 32));
}

/** The key of a message encapsulated to our one-time response key. */
function decapsulatedKey(responseSk: KeyObject, mlkemCt: Uint8Array, info: Uint8Array): Buffer {
  assertMlKemSupported();
  return deriveE2eeKey(mlKem.decapsulate!(responseSk, mlkemCt), mlkemCt, info);
}

/** Decrypt `nonce ‖ ciphertext ‖ tag`; throws when it was changed or the key is another one. */
function chachaOpen(key: Uint8Array, sealed: Uint8Array): Buffer {
  const decipher = createDecipheriv('chacha20-poly1305', key, sealed.subarray(0, CHACHA_NONCE_BYTES), { authTagLength: CHACHA_TAG_BYTES });
  decipher.setAuthTag(sealed.subarray(-CHACHA_TAG_BYTES));
  return Buffer.concat([decipher.update(sealed.subarray(CHACHA_NONCE_BYTES, -CHACHA_TAG_BYTES)), decipher.final()]);
}

/**
 * Encrypt a request to an instance's key. The caller must have verified that the key belongs to an
 * attested instance: nothing here can tell. `responseSk` decrypts the answer to this one request.
 */
export function buildE2eeRequest(e2ePubkeyB64: string, payload: Record<string, unknown>): { blob: Buffer; responseSk: KeyObject } {
  assertMlKemSupported();
  const pubKey = mlkem768PublicKeyFromRaw(decodeBase64(e2ePubkeyB64, 'The Chutes E2E public key'));
  const response = generateMlKem768KeyPair();
  const { ciphertext, sharedKey } = mlKem.encapsulate!(pubKey);
  const plaintext = JSON.stringify({ ...payload, e2e_response_pk: rawPublicKeyFromMlKem768(response.publicKey).toString('base64') });
  const nonce = randomBytes(CHACHA_NONCE_BYTES);
  const cipher = createCipheriv('chacha20-poly1305', deriveE2eeKey(sharedKey, ciphertext, INFO_REQ), nonce, { authTagLength: CHACHA_TAG_BYTES });
  const encrypted = Buffer.concat([cipher.update(gzipSync(plaintext)), cipher.final()]);
  return { blob: Buffer.concat([ciphertext, nonce, encrypted, cipher.getAuthTag()]), responseSk: response.privateKey };
}

export function decryptE2eeResponse(responseBlob: Uint8Array, responseSk: KeyObject, maxDecompressedBytes = DEFAULT_MAX_RESPONSE_BYTES): Buffer {
  if (responseBlob.length <= MLKEM768_CT_BYTES + CHACHA_NONCE_BYTES + CHACHA_TAG_BYTES) {
    throw new Error('The Chutes E2EE response is too short');
  }
  const key = decapsulatedKey(responseSk, responseBlob.subarray(0, MLKEM768_CT_BYTES), INFO_RESP);
  return gunzipSync(chachaOpen(key, responseBlob.subarray(MLKEM768_CT_BYTES)), { maxOutputLength: maxDecompressedBytes });
}

export function decryptStreamInit(responseSk: KeyObject, mlkemCtB64: string): Buffer {
  const mlkemCt = decodeBase64(mlkemCtB64, 'The Chutes stream key');
  if (mlkemCt.length !== MLKEM768_CT_BYTES) {
    throw new Error(`The Chutes stream key is ${mlkemCt.length} bytes, not ${MLKEM768_CT_BYTES}`);
  }
  return decapsulatedKey(responseSk, mlkemCt, INFO_STREAM);
}

export function decryptStreamChunk(encChunkB64: string, streamKey: Buffer): Buffer {
  const raw = decodeBase64(encChunkB64, 'A Chutes stream chunk');
  if (raw.length < CHACHA_NONCE_BYTES + CHACHA_TAG_BYTES) throw new Error('A Chutes stream chunk is too short');
  return chachaOpen(streamKey, raw);
}

const LF = 0x0a;
const CR = 0x0d;
/** One line that names or numbers the event whose `data:` line comes next. */
const EVENT_HEADER_LINE = /^(?:event|id|retry):[^\n]*\n?$/;
/** The events that end an Anthropic Messages or OpenAI Responses stream, which has no `[DONE]`. */
const FINAL_EVENTS: ReadonlySet<unknown> = new Set(['message_stop', 'response.completed', 'response.incomplete', 'response.failed']);
/** The names of token counts. Any other text in the place of one could be an answer Chutes made up. */
const USAGE_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MAX_USAGE_DEPTH = 4;

/**
 * Turns Chutes' encrypted event stream back into the instance's own. Chutes' API sits between the instance and
 * this process, so what is not encrypted is dropped, except the three events Chutes sends in the open: token
 * usage (written anew, numbers only), errors and `[DONE]`. None of them can carry text a buyer reads as the answer.
 */
export class E2eeSseDecryptor {
  private _streamKey: Buffer | undefined;
  /** The parts of the line not ended yet. */
  private _partial: Uint8Array[] = [];
  private _partialBytes = 0;
  /** The last byte read ended a line as a CR, so an LF right after it belongs to the same line break. */
  private _afterCr = false;
  /** The `event:` name the next `data:` line has, outside the encryption and inside it. */
  private _eventName: string | undefined;
  private _innerEventName: string | undefined;
  private _failure: unknown;
  private _sawEncryptedChunk = false;
  private _sawError = false;
  private _sawDone = false;

  constructor(private readonly _responseSk: KeyObject) {}

  /** The stream key arrived. */
  get sawInit(): boolean {
    return this._streamKey !== undefined;
  }

  /** At least one chunk was decrypted, so the instance itself answered. */
  get sawEncryptedChunk(): boolean {
    return this._sawEncryptedChunk;
  }

  /** The instance or Chutes reported an error in the stream. */
  get sawError(): boolean {
    return this._sawError;
  }

  /** The stream said it is complete. */
  get sawDone(): boolean {
    return this._sawDone;
  }

  /** What the next call will throw: a bad event that came after good ones in the same chunk. */
  get failure(): unknown {
    return this._failure;
  }

  /**
   * The decrypted events completed by `chunk`. Throws on a stream that is malformed or was changed; when good
   * events came before the bad one in the same chunk, those are returned, `failure` is set and the next call throws.
   */
  push(chunk: Uint8Array): Uint8Array[] {
    return this._collect((out) => {
      let start = 0;
      if (this._afterCr && chunk.length > 0) {
        this._afterCr = false;
        if (chunk[0] === LF) start = 1;
      }
      let lf = chunk.indexOf(LF, start);
      let cr = chunk.indexOf(CR, start);
      while (lf !== -1 || cr !== -1) {
        const end = cr === -1 || (lf !== -1 && lf < cr) ? lf : cr;
        this._append(chunk.subarray(start, end));
        this._endLine(out);
        start = end + 1;
        if (end === cr) {
          if (start === chunk.length) this._afterCr = true;
          else if (chunk[start] === LF) start += 1;
          cr = chunk.indexOf(CR, start);
        }
        if (lf !== -1 && lf < start) lf = chunk.indexOf(LF, start);
      }
      // Copied, never a view: that would keep the whole network chunk in memory, and the caller may reuse it.
      this._append(Buffer.from(chunk.subarray(start)));
    });
  }

  /** The event of a last line without a line break. Call it at the end of every stream: it throws what `push` held back. */
  flush(): Uint8Array[] {
    return this._collect((out) => this._endLine(out));
  }

  private _collect(read: (out: Uint8Array[]) => void): Uint8Array[] {
    if (this._failure) throw this._failure;
    const out: Uint8Array[] = [];
    try {
      read(out);
    } catch (err) {
      this._failure = err;
      if (out.length === 0) throw err;
    }
    return out;
  }

  private _append(part: Uint8Array): void {
    if (part.length === 0) return;
    this._partialBytes += part.length;
    if (this._partialBytes > MAX_SSE_LINE_BYTES) throw new Error(`A Chutes stream line is longer than ${MAX_SSE_LINE_BYTES} bytes`);
    this._partial.push(part);
  }

  private _endLine(out: Uint8Array[]): void {
    const line = Buffer.concat(this._partial, this._partialBytes).toString('utf8');
    this._partial = [];
    this._partialBytes = 0;
    if (line === '') this._eventName = undefined;
    else if (line.startsWith('event:')) this._eventName = line.slice('event:'.length).trim();
    if (!line.startsWith('data:')) return;
    const raw = line.slice('data:'.length).trim();
    if (!raw) return;
    const event = this._event(raw, this._eventName === 'error');
    if (event) out.push(event);
  }

  private _event(raw: string, namedError: boolean): Buffer | undefined {
    if (raw === '[DONE]') {
      this._sawDone = true;
      return Buffer.from('data: [DONE]\n\n');
    }
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      if (namedError) return this._error(raw);
      // The parser's own message quotes the text.
      throw new Error('A Chutes stream event is not JSON');
    }
    if (!isPlainObject(event)) {
      if (namedError) return this._error(event);
      throw new Error('A Chutes stream event is not an object');
    }
    const { e2e_init: init, e2e } = event;
    if (init !== undefined) {
      if (typeof init !== 'string') throw new Error('The Chutes stream key is not text');
      if (this._streamKey) throw new Error('Chutes sent a second stream key');
      this._streamKey = decryptStreamInit(this._responseSk, init);
      return undefined;
    }
    if (e2e !== undefined) {
      if (typeof e2e !== 'string') throw new Error('A Chutes stream chunk is not text');
      if (!this._streamKey) throw new Error('Chutes sent a stream chunk before the stream key');
      const chunk = withLfOnly(decryptStreamChunk(e2e, this._streamKey));
      this._sawEncryptedChunk = true;
      if (chunk.length === 0) return undefined;
      this._readOutcome(chunk);
      return endEvent(chunk);
    }
    if (Object.hasOwn(event, 'usage')) {
      if (!this._streamKey) throw new Error('Chutes sent token usage before the stream key');
      if (!this._sawEncryptedChunk) throw new Error('Chutes sent token usage before any encrypted chunk');
      if (Object.keys(event).length !== 1) throw new Error('A Chutes usage event has other unencrypted fields');
      return Buffer.from(`data: ${JSON.stringify({ usage: cleanUsage(event['usage']) })}\n\n`);
    }
    const error = event['e2e_error'] ?? event['error'] ?? (namedError ? event : undefined);
    return error === undefined ? undefined : this._error(error);
  }

  private _error(error: unknown): Buffer {
    this._sawError = true;
    return Buffer.from(`data: ${JSON.stringify({ error })}\n\n`);
  }

  /** Whether the instance's own events end the stream or report an error. */
  private _readOutcome(chunk: Buffer): void {
    const lines = chunk.toString('utf8').split('\n');
    // The text after the last line break is a line of its own only when there is some.
    if (lines.at(-1) === '') lines.pop();
    for (const line of lines) {
      if (line === '') this._innerEventName = undefined;
      else if (line.startsWith('event:')) this._innerEventName = line.slice('event:'.length).trim();
      if (!line.startsWith('data:')) continue;
      const data = line.slice('data:'.length).trim();
      if (this._innerEventName === 'error') this._sawError = true;
      if (data === '[DONE]') this._sawDone = true;
      // Most events are neither, and a quote inside their text is escaped, so only a few are parsed.
      if (!/"(?:error|message_stop|response\.(?:completed|incomplete|failed))"/.test(data)) continue;
      let event: unknown;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      if (!isPlainObject(event)) continue;
      if (FINAL_EVENTS.has(event['type'])) this._sawDone = true;
      if (event['type'] === 'error' || (event['error'] !== undefined && event['error'] !== null)) this._sawError = true;
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The token counts of an unencrypted usage object and nothing else: Chutes could put text of its own anywhere
 * else in it. A count that is `null`, which model servers send for one they don't keep, is left out.
 */
function cleanUsage(usage: unknown, depth = 1): Record<string, unknown> {
  if (!isPlainObject(usage) || depth > MAX_USAGE_DEPTH) throw new Error('Chutes token usage is not an object of counts');
  const clean: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(usage)) {
    if (!USAGE_FIELD.test(name)) throw new Error('Chutes token usage has a field that is no count');
    if (value === null) continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < 0) throw new Error('Chutes token usage has a count that is negative or not finite');
      clean[name] = value;
    } else {
      clean[name] = cleanUsage(value, depth + 1);
    }
  }
  return clean;
}

/** A decrypted chunk with every line break as LF: a client that splits at LF only would miss a CR on its own. */
function withLfOnly(chunk: Buffer): Buffer {
  return chunk.includes(CR) ? Buffer.from(chunk.toString('latin1').replace(/\r\n?/g, '\n'), 'latin1') : chunk;
}

/**
 * Close a decrypted chunk as an event of its own. An instance encrypts its stream line by line, so an
 * `event:` line (Anthropic Messages, OpenAI Responses) comes apart from its `data:` line: ending the event
 * there would leave the data without its name.
 */
function endEvent(chunk: Buffer): Buffer {
  if (chunk.length < 512 && EVENT_HEADER_LINE.test(chunk.toString('utf8'))) {
    return chunk.at(-1) === LF ? chunk : Buffer.concat([chunk, Buffer.from('\n')]);
  }
  return Buffer.concat([chunk, Buffer.from('\n\n')]);
}
