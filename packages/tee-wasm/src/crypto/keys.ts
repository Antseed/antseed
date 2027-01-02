/**
 * Keys, signatures, sealing and buyer<->enclave E2E (SPEC sections 3.2, 3.5, 3.6).
 */
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as nodeSign,
  verify as nodeVerify,
  type KeyObject,
} from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import {
  ENCLAVE_SIGN_ALG,
  type E2eRequestEnvelopeV1,
  type E2eResponseChunkV1,
  type EnclaveSignAlgId,
  type EnclaveSignAlgName,
  type ExecutionMode,
  type Hex32,
  type PeerIdHex,
  type ProvisioningBundleV1,
  type SealedProvisioningBundleV1,
} from '../types.js';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  canonicalJcs,
  concatBytes,
  constantTimeEqual,
  hexToBytes,
  keccak256,
  keccak256Hex0x,
  lengthPrefixedUtf8,
  parseJsonBytesStrict,
  sha256,
  sha256Hex,
  sha256JcsHex,
  sha384,
  u32be,
  u64be,
  u8,
  utf8Bytes,
} from './canonical.js';

export const SECP256K1_N: bigint = secp256k1.CURVE.n;
const SECP256K1_HALF_N = SECP256K1_N / 2n;

export class SignatureError extends Error {
  override readonly name = 'SignatureError';
}
export class KeyAgreementError extends Error {
  override readonly name = 'KeyAgreementError';
}
export class DecryptionError extends Error {
  override readonly name = 'DecryptionError';
}

// ---------------------------------------------------------------------------
// secp256k1
// ---------------------------------------------------------------------------

export interface Secp256k1KeyPair {
  privateKey: Uint8Array;
  /** 33-byte compressed SEC1, 66 hex chars. */
  publicKeyHex: string;
  peerId: PeerIdHex;
}

export function generateSecp256k1KeyPair(): Secp256k1KeyPair {
  return secp256k1KeyPairFromPrivateKey(secp256k1.utils.randomPrivateKey());
}

export function secp256k1KeyPairFromPrivateKey(privateKey: Uint8Array): Secp256k1KeyPair {
  const publicKeyHex = bytesToHex(secp256k1.getPublicKey(privateKey, true));
  return { privateKey, publicKeyHex, peerId: peerIdFromCompressedPubKey(publicKeyHex) };
}

/** EVM address: last 20 bytes of keccak256(X || Y), without `0x`. */
export function peerIdFromCompressedPubKey(compressedPubKeyHex: string): PeerIdHex {
  const point = secp256k1.ProjectivePoint.fromHex(hexToBytes(compressedPubKeyHex, 33));
  return bytesToHex(keccak256(point.toRawBytes(false).slice(1)).subarray(12));
}

export function signSecp256k1(signingBytes: Uint8Array, privKey: Uint8Array): string {
  const sig = secp256k1.sign(keccak256(signingBytes), privKey, { lowS: true });
  if (sig.recovery !== 0 && sig.recovery !== 1) {
    throw new SignatureError('unrepresentable recovery id'); // probability ~2^-128
  }
  return bytesToHex(concatBytes(sig.toCompactRawBytes(), u8(sig.recovery + 27)));
}

/** Parses, range-checks (including low-S) and recovers. Throws `SignatureError`. */
function recoverCompressedPubKey(signingBytes: Uint8Array, sigHex: string): Uint8Array {
  let sig: Buffer;
  try {
    sig = hexToBytes(sigHex);
  } catch {
    throw new SignatureError('signature is not canonical hex');
  }
  if (sig.length !== 65) throw new SignatureError('signature must be 65 bytes');
  const v = sig[64]!;
  if (v !== 27 && v !== 28) throw new SignatureError('v must be 27 or 28');
  const r = BigInt(`0x${bytesToHex(sig.subarray(0, 32))}`);
  const s = BigInt(`0x${bytesToHex(sig.subarray(32, 64))}`);
  if (r === 0n || r >= SECP256K1_N || s === 0n) throw new SignatureError('r or s out of range');
  if (s > SECP256K1_HALF_N) throw new SignatureError('high-S signature rejected');
  try {
    return new secp256k1.Signature(r, s)
      .addRecoveryBit(v - 27)
      .recoverPublicKey(keccak256(signingBytes))
      .toRawBytes(true);
  } catch {
    throw new SignatureError('public key recovery failed');
  }
}

export function verifySecp256k1(
  signingBytes: Uint8Array,
  sigHex: string,
  expectedCompressedPubKeyHex: string,
): boolean {
  try {
    const expected = hexToBytes(expectedCompressedPubKeyHex, 33);
    return constantTimeEqual(recoverCompressedPubKey(signingBytes, sigHex), expected);
  } catch {
    return false;
  }
}

/** Recovers the signer's `peerId`. Throws `SignatureError` on any invalid or malleable signature. */
export function recoverPeerIdFromSecp256k1(signingBytes: Uint8Array, sigHex: string): PeerIdHex {
  return peerIdFromCompressedPubKey(bytesToHex(recoverCompressedPubKey(signingBytes, sigHex)));
}

// ---------------------------------------------------------------------------
// Raw 32-byte Ed25519 / X25519 keys <-> KeyObject (RFC 8410 DER prefixes)
// ---------------------------------------------------------------------------

const SPKI_PREFIX = {
  ed25519: Buffer.from('302a300506032b6570032100', 'hex'),
  x25519: Buffer.from('302a300506032b656e032100', 'hex'),
} as const;
const PKCS8_PREFIX = {
  ed25519: Buffer.from('302e020100300506032b657004220420', 'hex'),
  x25519: Buffer.from('302e020100300506032b656e04220420', 'hex'),
} as const;
type Curve25519 = keyof typeof SPKI_PREFIX;

function assertLength(bytes: Uint8Array, length: number, label: string): void {
  if (bytes.length !== length) throw new RangeError(`${label} must be ${length} bytes`);
}

function publicKeyFromRaw(curve: Curve25519, raw: Uint8Array): KeyObject {
  assertLength(raw, 32, `${curve} public key`);
  return createPublicKey({ key: concatBytes(SPKI_PREFIX[curve], raw), format: 'der', type: 'spki' });
}

function privateKeyFromRaw(curve: Curve25519, raw: Uint8Array): KeyObject {
  assertLength(raw, 32, `${curve} private key`);
  return createPrivateKey({ key: concatBytes(PKCS8_PREFIX[curve], raw), format: 'der', type: 'pkcs8' });
}

function rawPublicKey(key: KeyObject): Buffer {
  const publicKey = key.type === 'private' ? createPublicKey(key) : key;
  return Buffer.from(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
}

// ---------------------------------------------------------------------------
// ed25519
// ---------------------------------------------------------------------------

export interface Ed25519KeyPair {
  privateKey: Uint8Array; // 32B seed
  publicKeyHex: string;   // 32B raw
}

export function generateEd25519KeyPair(): Ed25519KeyPair {
  const privateKey = new Uint8Array(randomBytes(32));
  return { privateKey, publicKeyHex: bytesToHex(rawPublicKey(privateKeyFromRaw('ed25519', privateKey))) };
}

export function signEd25519(signingBytes: Uint8Array, privKey: Uint8Array): string {
  return bytesToHex(nodeSign(null, signingBytes, privateKeyFromRaw('ed25519', privKey)));
}

export function verifyEd25519(signingBytes: Uint8Array, sigHex: string, pubKeyHex: string): boolean {
  try {
    return nodeVerify(
      null,
      signingBytes,
      publicKeyFromRaw('ed25519', hexToBytes(pubKeyHex, 32)),
      hexToBytes(sigHex, 64),
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Unified enclave signing
// ---------------------------------------------------------------------------

export interface EnclaveSignKeyPair {
  alg: EnclaveSignAlgName;
  privateKey: Uint8Array;
  publicKeyHex: string;
}

export function enclaveSignAlgId(alg: EnclaveSignAlgName): EnclaveSignAlgId {
  switch (alg) {
    case 'secp256k1': return ENCLAVE_SIGN_ALG.SECP256K1;
    case 'ed25519': return ENCLAVE_SIGN_ALG.ED25519;
    default: throw new TypeError(`unknown enclave signature algorithm: ${String(alg)}`);
  }
}

export function enclaveSignPubKeyLength(algId: number): 33 | 32 {
  switch (algId) {
    case ENCLAVE_SIGN_ALG.SECP256K1: return 33;
    case ENCLAVE_SIGN_ALG.ED25519: return 32;
    default: throw new TypeError(`unknown enclave signature algorithm id: ${algId}`);
  }
}

export function generateEnclaveSignKeyPair(alg: EnclaveSignAlgName = 'secp256k1'): EnclaveSignKeyPair {
  const { privateKey, publicKeyHex } = enclaveSignAlgId(alg) === ENCLAVE_SIGN_ALG.SECP256K1
    ? generateSecp256k1KeyPair()
    : generateEd25519KeyPair();
  return { alg, privateKey, publicKeyHex };
}

export function signEnclaveMessage(
  alg: EnclaveSignAlgName,
  signingBytes: Uint8Array,
  privKey: Uint8Array,
): string {
  return enclaveSignAlgId(alg) === ENCLAVE_SIGN_ALG.SECP256K1
    ? signSecp256k1(signingBytes, privKey)
    : signEd25519(signingBytes, privKey);
}

export function verifyEnclaveMessage(
  alg: EnclaveSignAlgName,
  signingBytes: Uint8Array,
  sigHex: string,
  pubKeyHex: string,
): boolean {
  switch (alg) {
    case 'secp256k1': return verifySecp256k1(signingBytes, sigHex, pubKeyHex);
    case 'ed25519': return verifyEd25519(signingBytes, sigHex, pubKeyHex);
    default: return false; // `alg` may come from an untrusted receipt
  }
}

/** `SHA-256(u8(algId) || enclaveSignPubKeyBytes)` */
export function computeEnclaveInstanceId(algId: number, pubKeyBytes: Uint8Array): Hex32 {
  assertLength(pubKeyBytes, enclaveSignPubKeyLength(algId), 'enclaveSignPubKey');
  return sha256Hex(concatBytes(u8(algId), pubKeyBytes));
}

// ---------------------------------------------------------------------------
// X25519
// ---------------------------------------------------------------------------

export interface X25519KeyPair {
  privateKey: KeyObject;
  publicKeyHex: Hex32;
}

export function generateX25519KeyPair(): X25519KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return { privateKey, publicKeyHex: bytesToHex(rawPublicKey(publicKey)) };
}

/** Accepts a KeyObject or raw 32-byte scalar. MUST-reject rule: all-zero shared secrets. */
export function x25519DiffieHellman(privKey: KeyObject | Uint8Array, peerPubBytes: Uint8Array): Buffer {
  const privateKey = privKey instanceof Uint8Array ? privateKeyFromRaw('x25519', privKey) : privKey;
  const publicKey = publicKeyFromRaw('x25519', peerPubBytes);
  let ss: Buffer;
  try {
    ss = diffieHellman({ privateKey, publicKey });
  } catch {
    // OpenSSL itself refuses low-order points; other providers return zeros (checked below).
    throw new KeyAgreementError('X25519 derivation failed (low-order peer key)');
  }
  if (ss.every((b) => b === 0)) throw new KeyAgreementError('X25519 all-zero shared secret');
  return ss;
}

// ---------------------------------------------------------------------------
// AES-256-GCM / HKDF
// ---------------------------------------------------------------------------

const GCM_TAG_BYTES = 16;

export function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, length));
}

export function aesGcmSeal(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, plaintext: Uint8Array) {
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = concatBytes(cipher.update(plaintext), cipher.final());
  return { ciphertextB64: bytesToBase64(ciphertext), tagB64: bytesToBase64(cipher.getAuthTag()) };
}

/** Throws `DecryptionError`. */
export function aesGcmOpen(
  key: Uint8Array,
  iv: Uint8Array,
  aad: Uint8Array,
  sealed: { ciphertextB64: string; tagB64: string },
): Buffer {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(base64ToBytes(sealed.tagB64, GCM_TAG_BYTES));
    return concatBytes(decipher.update(base64ToBytes(sealed.ciphertextB64)), decipher.final());
  } catch {
    throw new DecryptionError('AEAD authentication failed');
  }
}

// ---------------------------------------------------------------------------
// Provisioning seal (SPEC section 3.5)
// ---------------------------------------------------------------------------

function provisioningCipherParams(
  ss: Uint8Array,
  sellerEphPub: Uint8Array,
  enclaveEncPub: Uint8Array,
  peerId: PeerIdHex,
  tlsTrustBundleHash: Hex32,
): { key: Buffer; aad: Buffer } {
  const peerIdBytes = hexToBytes(peerId, 20);
  const bundleHashBytes = hexToBytes(tlsTrustBundleHash, 32);
  const salt = sha256(concatBytes(utf8Bytes('antseed-seal-v1'), sellerEphPub, enclaveEncPub));
  const info = concatBytes(utf8Bytes('antseed-seal-bundle-v1'), peerIdBytes, bundleHashBytes);
  return {
    key: hkdfSha256(ss, salt, info, 32),
    aad: concatBytes(utf8Bytes('antseed-seal-aad-v1'), peerIdBytes, enclaveEncPub, bundleHashBytes),
  };
}

export function sealProvisioningBundle(input: {
  bundle: ProvisioningBundleV1;
  peerId: PeerIdHex;
  enclaveEncPubKey: Hex32;
  tlsTrustBundleHash: Hex32;
}): SealedProvisioningBundleV1 {
  const enclaveEncPub = hexToBytes(input.enclaveEncPubKey, 32);
  const eph = generateX25519KeyPair();
  const { key, aad } = provisioningCipherParams(
    x25519DiffieHellman(eph.privateKey, enclaveEncPub),
    hexToBytes(eph.publicKeyHex, 32),
    enclaveEncPub,
    input.peerId,
    input.tlsTrustBundleHash,
  );
  const iv = randomBytes(12);
  return {
    version: 1,
    sellerEphPubKey: eph.publicKeyHex,
    ivB64: bytesToBase64(iv),
    ...aesGcmSeal(key, iv, aad, utf8Bytes(canonicalJcs(input.bundle))),
  };
}

/** The enclave public key is derived from `sealPrivateKey`, so it can never be mismatched. */
export function unsealProvisioningBundle(input: {
  sealed: SealedProvisioningBundleV1;
  sealPrivateKey: KeyObject;
  peerId: PeerIdHex;
  tlsTrustBundleHash: Hex32;
}): ProvisioningBundleV1 {
  const { sealed } = input;
  if (sealed.version !== 1) throw new DecryptionError('unsupported sealed bundle version');
  const sellerEphPub = hexToBytes(sealed.sellerEphPubKey, 32);
  const { key, aad } = provisioningCipherParams(
    x25519DiffieHellman(input.sealPrivateKey, sellerEphPub),
    sellerEphPub,
    rawPublicKey(input.sealPrivateKey),
    input.peerId,
    input.tlsTrustBundleHash,
  );
  return parseJsonBytesStrict<ProvisioningBundleV1>(
    aesGcmOpen(key, base64ToBytes(sealed.ivB64, 12), aad, sealed),
  );
}

// ---------------------------------------------------------------------------
// antseed-e2e-v1 (SPEC section 3.6)
// ---------------------------------------------------------------------------

export interface E2eIdentity {
  buyerPeerId: PeerIdHex;
  sellerPeerId: PeerIdHex;
  channelId: string;
  requestId: string;
}

export interface E2eKeys {
  reqKey: Buffer;  // 32B
  reqIv: Buffer;   // 12B
  respKey: Buffer; // 32B
  respIv: Buffer;  // 12B
}

/** Everything either side needs to process one request's response chunks. */
export interface E2eContext extends E2eIdentity {
  keys: E2eKeys;
}

export interface PlainHttpRequest {
  method: string;
  path: string;
  bodyBytes: Uint8Array;
}

/** `peerIds || lp(channelId) || lp(requestId)`: shared by the KDF info and both AADs. */
function e2eIdentityBytes(id: E2eIdentity): Buffer {
  return concatBytes(
    hexToBytes(id.buyerPeerId, 20),
    hexToBytes(id.sellerPeerId, 20),
    lengthPrefixedUtf8(id.channelId),
    lengthPrefixedUtf8(id.requestId),
  );
}

export function deriveE2eKeys(input: E2eIdentity & {
  sharedSecret: Uint8Array;
  buyerEphPub: Uint8Array;
  enclaveEncPub: Uint8Array;
}): E2eKeys {
  assertLength(input.buyerEphPub, 32, 'buyerEphPub');
  assertLength(input.enclaveEncPub, 32, 'enclaveEncPub');
  const salt = sha256(concatBytes(utf8Bytes('antseed-e2e-v1'), input.buyerEphPub, input.enclaveEncPub));
  const info = concatBytes(utf8Bytes('antseed-e2e-keys-v1'), e2eIdentityBytes(input));
  const okm = hkdfSha256(input.sharedSecret, salt, info, 88);
  return {
    reqKey: okm.subarray(0, 32),
    reqIv: okm.subarray(32, 44),
    respKey: okm.subarray(44, 76),
    respIv: okm.subarray(76, 88),
  };
}

function e2eRequestAad(id: E2eIdentity, buyerEphPub: Uint8Array): Buffer {
  return concatBytes(utf8Bytes('antseed-e2e-req-v1'), e2eIdentityBytes(id), buyerEphPub);
}

/** The canonical request encoding: both the E2E plaintext and the `buyerRequestHash` preimage. */
export function encodeCanonicalRequest(request: PlainHttpRequest): Buffer {
  return utf8Bytes(canonicalJcs({
    method: request.method,
    path: request.path,
    bodyB64: bytesToBase64(request.bodyBytes),
  }));
}

function decodeCanonicalRequest(plaintext: Uint8Array): PlainHttpRequest {
  const value = parseJsonBytesStrict<Record<string, unknown> | null>(plaintext);
  if (typeof value !== 'object' || value === null) throw new DecryptionError('malformed request plaintext');
  const { method, path, bodyB64 } = value;
  if (typeof method !== 'string' || typeof path !== 'string' || typeof bodyB64 !== 'string') {
    throw new DecryptionError('malformed request plaintext');
  }
  const request = { method, path, bodyBytes: base64ToBytes(bodyB64) };
  // Re-encoding rejects extra keys and any non-canonical alias of the same request.
  if (!constantTimeEqual(encodeCanonicalRequest(request), plaintext)) {
    throw new DecryptionError('request plaintext is not canonical');
  }
  return request;
}

/** Buyer side. Uses a fresh ephemeral key per call and returns the context for decrypting the response. */
export function encryptE2eRequest(input: E2eIdentity & {
  enclaveEncPubKey: Hex32;
  request: PlainHttpRequest;
}): { envelope: E2eRequestEnvelopeV1; context: E2eContext; buyerEphPub: Buffer } {
  const enclaveEncPub = hexToBytes(input.enclaveEncPubKey, 32);
  const eph = generateX25519KeyPair();
  const buyerEphPub = hexToBytes(eph.publicKeyHex, 32);
  const identity: E2eIdentity = {
    buyerPeerId: input.buyerPeerId,
    sellerPeerId: input.sellerPeerId,
    channelId: input.channelId,
    requestId: input.requestId,
  };
  const keys = deriveE2eKeys({
    ...identity,
    sharedSecret: x25519DiffieHellman(eph.privateKey, enclaveEncPub),
    buyerEphPub,
    enclaveEncPub,
  });
  const sealed = aesGcmSeal(
    keys.reqKey,
    keys.reqIv,
    e2eRequestAad(identity, buyerEphPub),
    encodeCanonicalRequest(input.request),
  );
  return {
    envelope: {
      version: 1,
      scheme: 'antseed-e2e-v1',
      ...identity,
      buyerEphPubKey: eph.publicKeyHex,
      ...sealed,
    },
    context: { ...identity, keys },
    buyerEphPub,
  };
}

/**
 * Enclave side.
 *
 * SECURITY: response keys and IVs are a pure function of the envelope, so
 * answering the same envelope twice reuses AES-GCM nonces. The runtime MUST
 * reject any `buyerEphPub` it has already served in this enclave session.
 */
export function decryptE2eRequest(input: {
  envelope: E2eRequestEnvelopeV1;
  enclavePrivateKey: KeyObject;
  expectedSellerPeerId: PeerIdHex;
}): { request: PlainHttpRequest; context: E2eContext; buyerEphPub: Buffer } {
  const { envelope } = input;
  if (envelope.version !== 1 || envelope.scheme !== 'antseed-e2e-v1') {
    throw new DecryptionError('unsupported E2E envelope');
  }
  if (envelope.sellerPeerId !== input.expectedSellerPeerId) {
    throw new DecryptionError('E2E envelope addressed to a different seller');
  }
  const identity: E2eIdentity = {
    buyerPeerId: envelope.buyerPeerId,
    sellerPeerId: envelope.sellerPeerId,
    channelId: envelope.channelId,
    requestId: envelope.requestId,
  };
  const buyerEphPub = hexToBytes(envelope.buyerEphPubKey, 32);
  const keys = deriveE2eKeys({
    ...identity,
    sharedSecret: x25519DiffieHellman(input.enclavePrivateKey, buyerEphPub),
    buyerEphPub,
    enclaveEncPub: rawPublicKey(input.enclavePrivateKey),
  });
  const plaintext = aesGcmOpen(keys.reqKey, keys.reqIv, e2eRequestAad(identity, buyerEphPub), envelope);
  return { request: decodeCanonicalRequest(plaintext), context: { ...identity, keys }, buyerEphPub };
}

/** `respIv XOR (0x00^4 || u64be(seq))` */
function e2eChunkIv(respIv: Uint8Array, seq: number): Buffer {
  const mask = concatBytes(Buffer.alloc(4), u64be(seq));
  return Buffer.from(mask.map((b, i) => b ^ respIv[i]!));
}

function e2eChunkAad(id: E2eIdentity, seq: number, isFinal: boolean): Buffer {
  return concatBytes(
    utf8Bytes('antseed-e2e-resp-v1'),
    e2eIdentityBytes(id),
    u64be(seq),
    u8(isFinal ? 1 : 0),
  );
}

export function encryptE2eResponseChunk(
  context: E2eContext,
  seq: number,
  isFinal: boolean,
  chunkPlaintext: Uint8Array,
): E2eResponseChunkV1 {
  return {
    version: 1,
    requestId: context.requestId,
    seq,
    isFinal,
    ...aesGcmSeal(
      context.keys.respKey,
      e2eChunkIv(context.keys.respIv, seq),
      e2eChunkAad(context, seq, isFinal),
      chunkPlaintext,
    ),
  };
}

export function decryptE2eResponseChunk(
  context: E2eContext,
  chunk: E2eResponseChunkV1,
  expectedSeq: number,
): Buffer {
  if (chunk.version !== 1 || chunk.requestId !== context.requestId || typeof chunk.isFinal !== 'boolean') {
    throw new DecryptionError('malformed E2E response chunk');
  }
  if (chunk.seq !== expectedSeq) {
    throw new DecryptionError(`E2E chunk out of order: expected ${expectedSeq}, got ${chunk.seq}`);
  }
  return aesGcmOpen(
    context.keys.respKey,
    e2eChunkIv(context.keys.respIv, expectedSeq),
    e2eChunkAad(context, expectedSeq, chunk.isFinal),
    chunk,
  );
}

/** Buyer-side stream state: enforces `seq = 0..N` ending with exactly one final chunk. */
export class E2eResponseDecryptor {
  private nextSeq = 0;
  private finished = false;

  constructor(private readonly context: E2eContext) {}

  push(chunk: E2eResponseChunkV1): Buffer {
    if (this.finished) throw new DecryptionError('E2E chunk received after the final chunk');
    const plaintext = decryptE2eResponseChunk(this.context, chunk, this.nextSeq);
    this.nextSeq++;
    this.finished = chunk.isFinal;
    return plaintext;
  }

  /** Call when the transport ends: a missing final chunk means the host truncated the stream. */
  assertComplete(): void {
    if (!this.finished) throw new DecryptionError('E2E response truncated before the final chunk');
  }
}

// ---------------------------------------------------------------------------
// Request / response hashes (SPEC section 3.2)
// ---------------------------------------------------------------------------

export function hashRequest(request: PlainHttpRequest): string {
  return keccak256Hex0x(encodeCanonicalRequest(request));
}

export function hashResponse(rawPlaintextResponseBodyBytes: Uint8Array): string {
  return keccak256Hex0x(rawPlaintextResponseBodyBytes);
}

// ---------------------------------------------------------------------------
// Workload identity & RTMR3 (SPEC section 3.5)
// ---------------------------------------------------------------------------

export interface WorkloadIdInput {
  executionMode: ExecutionMode;
  wasmModuleHash: Hex32;
  policyManifestHash: Hex32;
  sealedAssetsRootHash: Hex32;
  egressPolicyHash: Hex32;
}

/** Accepts any superset of the fields, e.g. a full `EnclaveConfigDocumentV1`. */
export function computeWorkloadId(input: WorkloadIdInput): Hex32 {
  return sha256Hex(concatBytes(
    utf8Bytes('antseed-workload-v1'),
    lengthPrefixedUtf8(input.executionMode),
    hexToBytes(input.wasmModuleHash, 32),
    hexToBytes(input.policyManifestHash, 32),
    hexToBytes(input.sealedAssetsRootHash, 32),
    hexToBytes(input.egressPolicyHash, 32),
  ));
}

/** The 48-byte event digest passed to `extendRtmr3`. */
export function computeRtmr3EventDigest(workloadId: Hex32): Buffer {
  return sha384(concatBytes(utf8Bytes('antseed-wasm-load-v1'), u32be(32), hexToBytes(workloadId, 32)));
}

/** RTMR3 after exactly one extend from the zero state. */
export function computeExpectedRtmr3(workloadId: Hex32): Buffer {
  return sha384(concatBytes(Buffer.alloc(48), computeRtmr3EventDigest(workloadId)));
}

export function computeEgressPolicyHash(allowedUpstreams: readonly string[]): Hex32 {
  return sha256JcsHex([...allowedUpstreams].sort());
}

/** Hash of `{ assetId: SHA-256(content) }`. String assets are hashed as UTF-8. */
export function computeSealedAssetsRootHash(
  sealedAssets: Readonly<Record<string, string | Uint8Array>> = {},
): Hex32 {
  return sha256JcsHex(Object.fromEntries(
    Object.entries(sealedAssets).map(([id, content]) => [
      id,
      sha256Hex(typeof content === 'string' ? utf8Bytes(content) : content),
    ]),
  ));
}
