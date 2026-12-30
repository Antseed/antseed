import { execFile } from 'node:child_process';
import { createDecipheriv, createHash, hkdfSync, randomBytes, X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { secp256k1 } from '@noble/curves/secp256k1';
import { SigningKey, computeAddress, keccak256 as ethersKeccak256 } from 'ethers';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DuplicateJsonKeyError,
  canonicalJcs,
  concatBytes,
  hexToBytes,
  keccak256,
  keccak256Hex0x,
  parseJsonStrict,
  sha256Hex,
  u32be,
  u64be,
  utf8Bytes,
} from '../src/crypto/canonical.js';
import {
  QuoteVerificationError,
  QUOTE_BODY_BYTES,
  SimulatedTdxAuthority,
  SimulatedTdxQuoteProvider,
  createSimulatedVerifyQuoteFn,
} from '../src/crypto/hardware-quote.js';
import {
  E2eResponseDecryptor,
  SECP256K1_N,
  computeEgressPolicyHash,
  computeEnclaveInstanceId,
  computeExpectedRtmr3,
  computeRtmr3EventDigest,
  computeSealedAssetsRootHash,
  computeWorkloadId,
  decryptE2eRequest,
  decryptE2eResponseChunk,
  encryptE2eRequest,
  encryptE2eResponseChunk,
  generateEnclaveSignKeyPair,
  generateSecp256k1KeyPair,
  generateX25519KeyPair,
  hashRequest,
  hashResponse,
  recoverPeerIdFromSecp256k1,
  sealProvisioningBundle,
  signEnclaveMessage,
  signSecp256k1,
  unsealProvisioningBundle,
  verifyEnclaveMessage,
  verifySecp256k1,
  x25519DiffieHellman,
} from '../src/crypto/keys.js';
import { buildAntseedRdV2, type ReportDataIngredients } from '../src/crypto/report-data.js';
import {
  ANTHROPIC_HOST,
  SCT_CERT_OID,
  computeTlsTrustBundleHash,
  createCaFixtures,
  extractCertSctBundle,
  getCertSha256,
  getCertSpkiSha256,
  mintCertificate,
  signSctBundle,
  verifyCertScts,
  verifySctBundle,
  type ServerIdentity,
} from '../src/tls/ca-fixtures.js';
import { AnthropicMockServer, MockUpstreamCluster, type MockTlsServer } from '../src/tls/mock-upstreams.js';
import {
  PinnedEgressClient,
  type PinnedEgressClientOptions,
  type PinnedEgressRequest,
} from '../src/tls/pinned-egress.js';
import {
  ENCLAVE_SIGN_ALG,
  HOST_IMPORT_NAMES,
  MODE_CAPABILITIES,
  QUOTE_PURPOSE,
  type ProvisioningBundleV1,
  type TcbStatus,
} from '../src/types.js';

const HOUR_MS = 3_600_000;
const hex32 = (byte: string): string => byte.repeat(32);
const nodeSha = (alg: string, data: Uint8Array): Buffer => createHash(alg).update(data).digest();

/** Flips one bit of a base64 payload, keeping it canonical base64. */
function flipBit(b64: string): string {
  const bytes = Buffer.from(b64, 'base64');
  bytes[0]! ^= 1;
  return bytes.toString('base64');
}

// ---------------------------------------------------------------------------
// Canonical JSON
// ---------------------------------------------------------------------------

describe('strict JSON parser', () => {
  it.each([
    ['top level', '{"model":"claude-opus-4-6","model":"claude-haiku-4-5"}'],
    ['nested object', '{"a":{"b":[{"x":1,"y":2,"x":3}]}}'],
    ['escaped alias', '{"model":1,"mod\\u0065l":2}'],
    ['__proto__', '{"__proto__":1,"__proto__":2}'],
  ])('rejects duplicate keys: %s', (_name, input) => {
    expect(() => parseJsonStrict(input)).toThrow(DuplicateJsonKeyError);
  });

  it('allows the same key in sibling objects', () => {
    expect(parseJsonStrict('[{"a":1},{"a":2}]')).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it.each([
    '', '{', '{"a":1,}', '[1,]', '[1 2]', '{"a" 1}', '{a:1}', "{'a':1}", '{"a":1} x', '01', '1.', '.5', '+1',
    '-', '1e', 'NaN', 'Infinity', '1e999', 'tru', '"abc', '"a\nb"', '"\u0000"', '"\\x"', '"\\u12G4"', '"\\u12',
    '\ufeff{}', '\u00a0{}', '['.repeat(5000),
  ])('rejects invalid JSON %j', (input) => {
    expect(() => parseJsonStrict(input)).toThrow(SyntaxError);
  });

  it('agrees with JSON.parse on valid documents', () => {
    const doc = ' {"s":"q\\"\\\\\\/\\b\\f\\n\\r\\t\\u00e9\\ud83d\\ude00 \u{1f600}","n":[0,-0,-1.5e-3,1E+2],"t":true,'
      + '"f":false,"z":null,"o":{},"a":[],"__proto__":{"x":1}}\r\n\t';
    const parsed = parseJsonStrict<Record<string, unknown>>(doc);
    expect(parsed).toEqual(JSON.parse(doc));
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });
});

describe('canonicalJcs', () => {
  it('sorts keys recursively by UTF-16 code unit, compactly, omitting undefined', () => {
    // U+1F600 (surrogates d83d...) sorts before U+FB33 in UTF-16, but not by code point.
    expect(canonicalJcs({ '\ufb33': 1, '\u{1f600}': 2, b: { d: 1, c: [3, { z: 1, y: undefined }] }, a: null, B: 'x' }))
      .toBe('{"B":"x","a":null,"b":{"c":[3,{"z":1}],"d":1},"\u{1f600}":2,"\ufb33":1}');
  });

  it('rejects getters and setters without running them', () => {
    let reads = 0;
    const withGetter = { a: 1, get b() { return ++reads; } };
    const inArray = Object.defineProperty([1], 1, { get: () => ++reads, enumerable: true });
    const setterOnly = Object.defineProperty({}, 'c', { set: () => {}, enumerable: true });
    for (const value of [withGetter, { deep: [withGetter] }, inArray, setterOnly]) expect(() => canonicalJcs(value)).toThrow('accessor');
    expect(reads).toBe(0);
  });

  it('reads every property once', () => {
    const reads: string[] = [];
    const target = { b: 1, a: [2] };
    const watched = new Proxy(target, {
      get: () => { throw new Error('plain read'); },
      getOwnPropertyDescriptor: (t, key) => { reads.push(String(key)); return Reflect.getOwnPropertyDescriptor(t, key); },
      ownKeys: () => ['b', 'a'],
    });
    expect(canonicalJcs({ watched })).toBe('{"watched":{"a":[2],"b":1}}');
    expect(reads.slice(-2)).toEqual(['a', 'b']); // Object.keys looked at both before, for enumerability only
  });

  it('rejects cycles, but not a value that occurs twice', () => {
    const loop: Record<string, unknown> = { a: 1 };
    loop.self = { inner: [loop] };
    const list: unknown[] = [];
    list.push(list);
    for (const value of [loop, list]) expect(() => canonicalJcs(value)).toThrow(new TypeError('canonicalJcs: cyclic structure'));
    const shared = { x: [1] };
    expect(canonicalJcs([shared, { shared }, shared.x])).toBe('[{"x":[1]},{"shared":{"x":[1]}},[1]]');
  });

  it.each([
    ['NaN', { a: NaN }], ['Infinity', [Infinity]], ['BigInt', { a: 1n }], ['function', { a: () => 1 }],
    ['symbol', [Symbol('x')]], ['undefined in array', [undefined]], ['undefined', undefined],
    ['Date', new Date()], ['bytes', new Uint8Array(1)], ['Map', new Map()],
  ])('rejects %s', (_name, value) => {
    expect(() => canonicalJcs(value)).toThrow(TypeError);
  });
});

describe('byte helpers', () => {
  it('packs big-endian and rejects non-canonical hex', () => {
    expect(u32be(0x01020304).toString('hex')).toBe('01020304');
    expect(u64be(2 ** 40 + 1).toString('hex')).toBe('0000010000000001');
    expect(() => u32be(2 ** 32)).toThrow(RangeError);
    expect(() => u64be(-1)).toThrow(RangeError);
    for (const bad of ['AB', '0xab', 'abc', 'zz']) expect(() => hexToBytes(bad)).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// Signatures & key agreement
// ---------------------------------------------------------------------------

describe('secp256k1', () => {
  const message = utf8Bytes('antseed foundation test');

  it('matches ethers for RFC 6979 low-S signatures and peerId derivation', () => {
    for (let i = 0; i < 16; i++) {
      const kp = generateSecp256k1KeyPair();
      const payload = concatBytes(message, u32be(i));
      const oracle = new SigningKey(kp.privateKey);
      const sig = signSecp256k1(payload, kp.privateKey);
      expect(`0x${sig}`).toBe(oracle.sign(ethersKeccak256(payload)).serialized);
      expect(`0x${kp.publicKeyHex}`).toBe(oracle.compressedPublicKey);
      expect(`0x${kp.peerId}`).toBe(computeAddress(oracle.publicKey).toLowerCase());
      expect(verifySecp256k1(payload, sig, kp.publicKeyHex)).toBe(true);
      expect(recoverPeerIdFromSecp256k1(payload, sig)).toBe(kp.peerId);
    }
  });

  it('rejects the high-S twin of a valid signature', () => {
    const kp = generateSecp256k1KeyPair();
    const sig = hexToBytes(signSecp256k1(message, kp.privateKey));
    const s = BigInt(`0x${sig.subarray(32, 64).toString('hex')}`);
    const twin = concatBytes(
      sig.subarray(0, 32),
      Buffer.from((SECP256K1_N - s).toString(16).padStart(64, '0'), 'hex'),
      Buffer.of(sig[64] === 27 ? 28 : 27),
    ).toString('hex');
    // The twin is mathematically valid and recovers the same key, so only the low-S rule stops it.
    const recovered = new secp256k1.Signature(BigInt(`0x${twin.slice(0, 64)}`), SECP256K1_N - s)
      .addRecoveryBit(sig[64] === 27 ? 1 : 0)
      .recoverPublicKey(keccak256(message));
    expect(recovered.toHex(true)).toBe(kp.publicKeyHex);
    expect(verifySecp256k1(message, twin, kp.publicKeyHex)).toBe(false);
    expect(() => recoverPeerIdFromSecp256k1(message, twin)).toThrow('high-S');
  });

  it('rejects malformed, foreign and altered signatures', () => {
    const kp = generateSecp256k1KeyPair();
    const sig = signSecp256k1(message, kp.privateKey);
    const n = SECP256K1_N.toString(16);
    const bad = [
      sig.slice(0, 128),                            // 64 bytes
      `${sig}00`,                                   // 66 bytes
      `${sig.slice(0, 128)}00`,                     // v = 0
      `${sig.slice(0, 128)}1d`,                     // v = 29
      `${'00'.repeat(32)}${sig.slice(64)}`,         // r = 0
      `${n}${sig.slice(64)}`,                       // r = N
      `${sig.slice(0, 64)}${'00'.repeat(32)}1b`,    // s = 0
      sig.toUpperCase(),                            // hex alias
      `0x${sig}`,
    ];
    for (const s of bad) {
      expect(verifySecp256k1(message, s, kp.publicKeyHex)).toBe(false);
      expect(() => recoverPeerIdFromSecp256k1(message, s)).toThrow();
    }
    expect(verifySecp256k1(utf8Bytes('other'), sig, kp.publicKeyHex)).toBe(false);
    expect(verifySecp256k1(message, sig, generateSecp256k1KeyPair().publicKeyHex)).toBe(false);
  });
});

describe('enclave signing', () => {
  it.each(['secp256k1', 'ed25519'] as const)('signs and verifies with %s', (alg) => {
    const kp = generateEnclaveSignKeyPair(alg);
    const message = utf8Bytes('receipt');
    const sig = signEnclaveMessage(alg, message, kp.privateKey);
    expect(kp.publicKeyHex).toHaveLength(alg === 'secp256k1' ? 66 : 64);
    expect(sig).toHaveLength(alg === 'secp256k1' ? 130 : 128);
    expect(verifyEnclaveMessage(alg, message, sig, kp.publicKeyHex)).toBe(true);
    expect(verifyEnclaveMessage(alg, utf8Bytes('receipt!'), sig, kp.publicKeyHex)).toBe(false);
    expect(verifyEnclaveMessage(alg, message, sig, generateEnclaveSignKeyPair(alg).publicKeyHex)).toBe(false);
    const other = alg === 'secp256k1' ? 'ed25519' : 'secp256k1';
    expect(verifyEnclaveMessage(other, message, sig, kp.publicKeyHex)).toBe(false);

    const algId = alg === 'secp256k1' ? ENCLAVE_SIGN_ALG.SECP256K1 : ENCLAVE_SIGN_ALG.ED25519;
    const pub = hexToBytes(kp.publicKeyHex);
    expect(computeEnclaveInstanceId(algId, pub))
      .toBe(nodeSha('sha256', Buffer.concat([Buffer.of(algId), pub])).toString('hex'));
    expect(() => computeEnclaveInstanceId(algId, pub.subarray(1))).toThrow(RangeError);
  });
});

describe('X25519', () => {
  it('agrees on both sides', () => {
    const a = generateX25519KeyPair();
    const b = generateX25519KeyPair();
    expect(x25519DiffieHellman(a.privateKey, hexToBytes(b.publicKeyHex)))
      .toEqual(x25519DiffieHellman(b.privateKey, hexToBytes(a.publicKeyHex)));
  });

  it.each([
    ['zero point', '00'.repeat(32)],
    ['order-1 point', `01${'00'.repeat(31)}`],
    ['order-8 point', 'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800'],
  ])('rejects the all-zero shared secret from a %s', (_name, point) => {
    expect(() => x25519DiffieHellman(generateX25519KeyPair().privateKey, hexToBytes(point)))
      .toThrow(/X25519/);
  });
});

// ---------------------------------------------------------------------------
// report_data
// ---------------------------------------------------------------------------

describe('antseed-rd-v2', () => {
  const nonce = Buffer.alloc(32, 7);
  const peerId = 'aa'.repeat(20);
  const signKey = generateEnclaveSignKeyPair('secp256k1');
  const base = { peerId, enclaveEncPubKey: hex32('bb') };
  const signing = {
    enclaveSignAlg: 'secp256k1', enclaveSignPubKey: signKey.publicKeyHex, runtimeConfigHash: hex32('cc'),
  } as const;
  const chainAnchorHash = hex32('dd');
  const tlsTrustBundleHash = hex32('ee');

  const prefix = (purpose: string): string =>
    `${Buffer.from('antseed-rd-v2').toString('hex')}${purpose}00000020${'07'.repeat(32)}`
    + `0100000014${peerId}0200000020${hex32('bb')}`;
  const signingTlv = `030000002201${signKey.publicKeyHex}0400000020${hex32('cc')}`;
  const expected = (hex: string): Buffer => nodeSha('sha512', Buffer.from(hex, 'hex'));

  it('produces the exact preimage for every purpose', () => {
    expect(buildAntseedRdV2(QUOTE_PURPOSE.INTERACTIVE, nonce, { ...base, ...signing }))
      .toEqual(expected(prefix('01') + signingTlv));
    expect(buildAntseedRdV2(QUOTE_PURPOSE.INTERACTIVE, nonce, { ...base, ...signing, chainAnchorHash }))
      .toEqual(expected(`${prefix('01')}${signingTlv}0500000020${chainAnchorHash}`));
    expect(buildAntseedRdV2(QUOTE_PURPOSE.DISCOVERY, nonce, { ...base, ...signing, chainAnchorHash }))
      .toEqual(expected(`${prefix('02')}${signingTlv}0500000020${chainAnchorHash}`));
    expect(buildAntseedRdV2(QUOTE_PURPOSE.PROVISION, nonce, { ...base, tlsTrustBundleHash }))
      .toEqual(expected(`${prefix('03')}0600000020${tlsTrustBundleHash}`));
  });

  const { INTERACTIVE, DISCOVERY, PROVISION } = QUOTE_PURPOSE;
  const { runtimeConfigHash: _r, ...noConfigHash } = signing;
  const { enclaveSignPubKey: _k, ...noSignKey } = signing;
  it.each<[string, 1 | 2 | 3, ReportDataIngredients, RegExp]>([
    ['0x01 without sign key', INTERACTIVE, { ...base, ...noSignKey }, /enclaveSignPubKey is required/],
    ['0x01 without config hash', INTERACTIVE, { ...base, ...noConfigHash }, /runtimeConfigHash is required/],
    ['0x01 with TLS hash', INTERACTIVE, { ...base, ...signing, tlsTrustBundleHash }, /tlsTrustBundleHash is forbidden/],
    ['0x02 without anchor', DISCOVERY, { ...base, ...signing }, /chainAnchorHash is required/],
    ['0x02 with TLS hash', DISCOVERY, { ...base, ...signing, chainAnchorHash, tlsTrustBundleHash }, /forbidden/],
    ['0x03 without TLS hash', PROVISION, base, /tlsTrustBundleHash is required/],
    ['0x03 with sign key', PROVISION, { ...base, ...signing, tlsTrustBundleHash }, /forbidden/],
    ['0x03 with anchor', PROVISION, { ...base, chainAnchorHash, tlsTrustBundleHash }, /chainAnchorHash is forbidden/],
  ])('rejects %s', (_name, purpose, ingredients, message) => {
    expect(() => buildAntseedRdV2(purpose, nonce, ingredients)).toThrow(message);
  });

  it('rejects unknown purposes and wrong field sizes', () => {
    expect(() => buildAntseedRdV2(4 as never, nonce, { ...base, ...signing })).toThrow(/unknown quote purpose/);
    expect(() => buildAntseedRdV2(INTERACTIVE, nonce.subarray(1), { ...base, ...signing })).toThrow(/32 bytes/);
    expect(() => buildAntseedRdV2(INTERACTIVE, nonce, { ...base, ...signing, enclaveSignAlg: 'ed25519' }))
      .toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Sealing & E2E
// ---------------------------------------------------------------------------

describe('provisioning seal', () => {
  const peerId = generateSecp256k1KeyPair().peerId;
  const tlsTrustBundleHash = hex32('12');
  const seal = generateX25519KeyPair();
  const bundle: ProvisioningBundleV1 = {
    executionMode: 'mode_b_private_verbatim',
    egressClass: 'sealed_kb_plus_canonical_llm',
    wasmBytesB64: 'AGFzbQ==',
    policyManifest: {
      version: 1, name: 'demo', workloadVersion: '1', executionMode: 'mode_b_private_verbatim',
      egressClass: 'sealed_kb_plus_canonical_llm', billingContract: 'margin_in_rate',
      allowedUpstreams: ['anthropic'], allowInspectableIntermediate: false, maxUpstreamCalls: 2,
      maxInjectedSystemBytes: 8192, maxInjectedContextBytes: 32768, maxTotalInjectedBytes: 40960,
      maxOverheadTokens: 0, maxOutputLengthRatioBps: 15000, minShingleOverlapBps: 3000,
      maxFuel: 100_000_000, maxMemoryPages: 256,
    },
    sealedAssets: { '1': 'private knowledge — ünïcode' },
    upstreamApiKeys: { anthropic: 'sk-ant-test' },
  };
  const sealed = sealProvisioningBundle({
    bundle, peerId, enclaveEncPubKey: seal.publicKeyHex, tlsTrustBundleHash,
  });
  const open = { sealPrivateKey: seal.privateKey, peerId, tlsTrustBundleHash };

  it('round-trips and matches the SPEC 3.5 derivation', () => {
    expect(unsealProvisioningBundle({ sealed, ...open })).toEqual(bundle);

    // Independent derivation straight from the spec text.
    const ephPub = Buffer.from(sealed.sellerEphPubKey, 'hex');
    const encPub = Buffer.from(seal.publicKeyHex, 'hex');
    const ids = Buffer.from(peerId, 'hex');
    const tlsHash = Buffer.from(tlsTrustBundleHash, 'hex');
    const ss = x25519DiffieHellman(seal.privateKey, ephPub);
    const key = Buffer.from(hkdfSync(
      'sha256', ss,
      nodeSha('sha256', Buffer.concat([Buffer.from('antseed-seal-v1'), ephPub, encPub])),
      Buffer.concat([Buffer.from('antseed-seal-bundle-v1'), ids, tlsHash]), 32,
    ));
    const gcm = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.ivB64, 'base64'));
    gcm.setAAD(Buffer.concat([Buffer.from('antseed-seal-aad-v1'), ids, encPub, tlsHash]));
    gcm.setAuthTag(Buffer.from(sealed.tagB64, 'base64'));
    const plain = Buffer.concat([gcm.update(Buffer.from(sealed.ciphertextB64, 'base64')), gcm.final()]);
    expect(plain.toString('utf8')).toBe(canonicalJcs(bundle));
  });

  it('rejects any AAD, ciphertext or key mismatch', () => {
    const attempts = [
      { sealed, ...open, tlsTrustBundleHash: hex32('13') },
      { sealed, ...open, peerId: 'ff'.repeat(20) },
      { sealed, ...open, sealPrivateKey: generateX25519KeyPair().privateKey },
      { sealed: { ...sealed, ciphertextB64: flipBit(sealed.ciphertextB64) }, ...open },
      { sealed: { ...sealed, tagB64: flipBit(sealed.tagB64) }, ...open },
      { sealed: { ...sealed, ivB64: flipBit(sealed.ivB64) }, ...open },
      { sealed: { ...sealed, sellerEphPubKey: generateX25519KeyPair().publicKeyHex }, ...open },
    ];
    for (const attempt of attempts) {
      expect(() => unsealProvisioningBundle(attempt)).toThrow('AEAD authentication failed');
    }
    expect(() => unsealProvisioningBundle({
      sealed: { ...sealed, sellerEphPubKey: '00'.repeat(32) }, ...open,
    })).toThrow(/X25519/);
  });
});

describe('antseed-e2e-v1', () => {
  const enclave = generateX25519KeyPair();
  const identity = {
    buyerPeerId: generateSecp256k1KeyPair().peerId,
    sellerPeerId: generateSecp256k1KeyPair().peerId,
    channelId: 'channel-ü',
    requestId: 'req-1',
  };
  const request = {
    method: 'POST', path: '/v1/messages', bodyBytes: utf8Bytes('{"messages":[{"content":"SECRET-PROMPT"}]}'),
  };
  const buyer = encryptE2eRequest({ ...identity, enclaveEncPubKey: enclave.publicKeyHex, request });
  const openRequest = (envelope = buyer.envelope) => decryptE2eRequest({
    envelope, enclavePrivateKey: enclave.privateKey, expectedSellerPeerId: identity.sellerPeerId,
  });

  it('round-trips a request without plaintext on the wire', () => {
    const opened = openRequest();
    expect(opened.request).toEqual({ ...request, bodyBytes: Buffer.from(request.bodyBytes) });
    expect(opened.context).toEqual(buyer.context);
    expect(hashRequest(opened.request)).toBe(hashRequest(request));
    const wire = JSON.stringify(buyer.envelope);
    expect(wire).not.toContain('SECRET-PROMPT');
    expect(wire).not.toContain(Buffer.from('SECRET-PROMPT').toString('base64').slice(0, 12));
  });

  it('matches the SPEC 3.6 key schedule, IVs and AADs', () => {
    const lp = (s: string) => Buffer.concat([u32be(Buffer.byteLength(s)), Buffer.from(s)]);
    const ids = Buffer.concat([
      Buffer.from(identity.buyerPeerId + identity.sellerPeerId, 'hex'), lp(identity.channelId), lp(identity.requestId),
    ]);
    const encPub = Buffer.from(enclave.publicKeyHex, 'hex');
    const okm = Buffer.from(hkdfSync(
      'sha256', x25519DiffieHellman(enclave.privateKey, buyer.buyerEphPub),
      nodeSha('sha256', Buffer.concat([Buffer.from('antseed-e2e-v1'), buyer.buyerEphPub, encPub])),
      Buffer.concat([Buffer.from('antseed-e2e-keys-v1'), ids]), 88,
    ));
    const gcmOpen = (key: Buffer, iv: Buffer, aad: Buffer, box: { ciphertextB64: string; tagB64: string }) => {
      const gcm = createDecipheriv('aes-256-gcm', key, iv);
      gcm.setAAD(aad);
      gcm.setAuthTag(Buffer.from(box.tagB64, 'base64'));
      return Buffer.concat([gcm.update(Buffer.from(box.ciphertextB64, 'base64')), gcm.final()]).toString('utf8');
    };
    expect(gcmOpen(
      okm.subarray(0, 32), okm.subarray(32, 44),
      Buffer.concat([Buffer.from('antseed-e2e-req-v1'), ids, buyer.buyerEphPub]), buyer.envelope,
    )).toBe(canonicalJcs({
      method: 'POST', path: '/v1/messages', bodyB64: Buffer.from(request.bodyBytes).toString('base64'),
    }));

    const seq = 258; // 0x0102: exercises two IV bytes
    const iv = Buffer.from(okm.subarray(76, 88));
    iv[10]! ^= 0x01;
    iv[11]! ^= 0x02;
    expect(gcmOpen(
      okm.subarray(44, 76), iv,
      Buffer.concat([Buffer.from('antseed-e2e-resp-v1'), ids, u64be(seq), Buffer.of(1)]),
      encryptE2eResponseChunk(buyer.context, seq, true, utf8Bytes('last')),
    )).toBe('last');
  });

  it('rejects tampered or re-addressed requests', () => {
    const e = buyer.envelope;
    for (const envelope of [
      { ...e, ciphertextB64: flipBit(e.ciphertextB64) },
      { ...e, requestId: 'req-2' },
      { ...e, channelId: 'channel-x' },
      { ...e, buyerPeerId: 'ff'.repeat(20) },
      { ...e, buyerEphPubKey: generateX25519KeyPair().publicKeyHex },
    ]) {
      expect(() => openRequest(envelope)).toThrow('AEAD authentication failed');
    }
    expect(() => openRequest({ ...e, sellerPeerId: 'ff'.repeat(20) })).toThrow(/different seller/);
    expect(() => openRequest({ ...e, buyerEphPubKey: '00'.repeat(32) })).toThrow(/X25519/);
  });

  describe('response chunks', () => {
    const parts = ['data: one\n\n', 'data: two\n\n', '', 'data: [DONE]\n\n'];
    const chunks = parts.map((p, i) =>
      encryptE2eResponseChunk(openRequest().context, i, i === parts.length - 1, utf8Bytes(p)));

    it('decrypts sequentially to the exact plaintext', () => {
      const stream = new E2eResponseDecryptor(buyer.context);
      const plain = Buffer.concat(chunks.map((c) => stream.push(c)));
      stream.assertComplete();
      expect(plain.toString()).toBe(parts.join(''));
      expect(hashResponse(plain)).toBe(ethersKeccak256(utf8Bytes(parts.join(''))));
      expect(() => stream.push(chunks[0]!)).toThrow(/after the final chunk/);
    });

    it('rejects reordering, relabelling, tampering, AAD mismatch and truncation', () => {
      const [c0, c1] = [chunks[0]!, chunks[1]!];
      const fresh = () => new E2eResponseDecryptor(buyer.context);
      expect(() => fresh().push(c1)).toThrow(/out of order/);
      expect(() => fresh().push({ ...c1, seq: 0 })).toThrow('AEAD authentication failed');
      expect(() => fresh().push({ ...c0, isFinal: true })).toThrow('AEAD authentication failed');
      expect(() => fresh().push({ ...c0, ciphertextB64: flipBit(c0.ciphertextB64) })).toThrow('AEAD');
      expect(() => decryptE2eResponseChunk({ ...buyer.context, channelId: 'other' }, c0, 0)).toThrow('AEAD');
      const truncated = fresh();
      truncated.push(c0);
      expect(() => truncated.assertComplete()).toThrow(/truncated/);
    });
  });
});

describe('canonical hashes', () => {
  it('hashes requests, responses and workload identity per SPEC 3.2 / 3.5', () => {
    const bodyBytes = Buffer.from([0, 255, 10]);
    expect(hashRequest({ method: 'POST', path: '/p', bodyBytes }))
      .toBe(ethersKeccak256(Buffer.from('{"bodyB64":"AP8K","method":"POST","path":"/p"}')));
    expect(hashResponse(bodyBytes)).toBe(keccak256Hex0x(bodyBytes));

    const sha = (s: string) => nodeSha('sha256', Buffer.from(s)).toString('hex');
    expect(computeEgressPolicyHash(['openai', 'anthropic'])).toBe(sha('["anthropic","openai"]'));
    expect(computeSealedAssetsRootHash()).toBe(sha('{}'));
    expect(computeSealedAssetsRootHash({ '2': 'b', '1': 'a' })).toBe(sha(`{"1":"${sha('a')}","2":"${sha('b')}"}`));

    const workloadId = computeWorkloadId({
      executionMode: 'mode_a_open_logic', wasmModuleHash: hex32('01'), policyManifestHash: hex32('02'),
      sealedAssetsRootHash: hex32('03'), egressPolicyHash: hex32('04'),
    });
    expect(workloadId).toBe(nodeSha('sha256', Buffer.concat([
      Buffer.from('antseed-workload-v1'), Buffer.from('00000011', 'hex'), Buffer.from('mode_a_open_logic'),
      Buffer.from(hex32('01') + hex32('02') + hex32('03') + hex32('04'), 'hex'),
    ])).toString('hex'));
    const event = nodeSha('sha384', Buffer.concat([
      Buffer.from('antseed-wasm-load-v1'), Buffer.from('00000020', 'hex'), Buffer.from(workloadId, 'hex'),
    ]));
    expect(computeRtmr3EventDigest(workloadId)).toEqual(event);
    expect(computeExpectedRtmr3(workloadId)).toEqual(nodeSha('sha384', Buffer.concat([Buffer.alloc(48), event])));
  });
});

describe('mode capability matrix', () => {
  it('bans synthesis and inspection imports from verbatim modes', () => {
    const banned = (mode: keyof typeof MODE_CAPABILITIES) =>
      HOST_IMPORT_NAMES.filter((n) => !MODE_CAPABILITIES[mode].allowedHostImports.includes(n));
    expect(HOST_IMPORT_NAMES).toHaveLength(13);
    expect(banned('mode_a_open_reseller')).toEqual([
      'asset_read', 'upstream_call_inspectable', 'upstream_read_body', 'respond_transform_handle', 'respond_bytes',
    ]);
    expect(banned('mode_b_private_verbatim'))
      .toEqual(['upstream_call_inspectable', 'upstream_read_body', 'respond_bytes']);
    expect(banned('mode_a_open_logic')).toEqual([]);
    expect(banned('mode_b_private_transformed')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Hardware quote
// ---------------------------------------------------------------------------

describe('simulated TDX quote', () => {
  const authority = SimulatedTdxAuthority.create();
  const verifyQuote = createSimulatedVerifyQuoteFn(authority.rootCaPem);
  const reportData = new Uint8Array(randomBytes(64));
  const nowSecs = Math.floor(Date.now() / 1000);

  it('round-trips measurements and the RTMR3 extend chain', async () => {
    const provider = new SimulatedTdxQuoteProvider({ authority });
    expect(provider.getMeasurements().rtMr3).toEqual(new Uint8Array(48));
    const workloadId = hex32('ab');
    provider.extendRtmr3(computeRtmr3EventDigest(workloadId));

    const { status, td } = await verifyQuote(await provider.generateQuote(reportData), undefined, nowSecs);
    expect(status).toBe('UpToDate');
    expect(td).toEqual({ ...provider.getMeasurements(), reportData });
    expect(Buffer.from(td!.rtMr3)).toEqual(computeExpectedRtmr3(workloadId));

    const second = Buffer.alloc(48, 9);
    provider.extendRtmr3(second);
    expect(Buffer.from(provider.getMeasurements().rtMr3))
      .toEqual(nodeSha('sha384', Buffer.concat([computeExpectedRtmr3(workloadId), second])));
    expect(() => provider.extendRtmr3(new Uint8Array(32))).toThrow(RangeError);
  });

  it('has the exact 331-byte body layout', async () => {
    const mrTd = Buffer.alloc(48, 0x11);
    const provider = new SimulatedTdxQuoteProvider({ authority, mrTd, debug: true, tcbStatus: 'Revoked', nowSecs: () => 5 });
    const quote = Buffer.from(await provider.generateQuote(reportData));
    expect(QUOTE_BODY_BYTES).toBe(331);
    expect(quote.subarray(0, 19).toString('hex')).toBe(`${Buffer.from('ASTX').toString('hex')}00040000008103${'01'.padEnd(16, '0')}`);
    expect(quote.subarray(19, 67)).toEqual(mrTd);
    expect(quote.subarray(259, 323)).toEqual(Buffer.from(reportData));
    expect(quote.subarray(323, 331).toString('hex')).toBe('0000000000000005');
    const pckLength = quote.readUInt32BE(331);
    expect(new X509Certificate(quote.subarray(335, 335 + pckLength)).issuer).toContain('Silicon Root CA');
    expect(quote.readUInt32BE(335 + pckLength)).toBe(quote.length - 339 - pckLength);
  });

  it.each<TcbStatus>(['UpToDate', 'SWHardeningNeeded', 'OutOfDate', 'Revoked', 'Unknown'])(
    'reports TCB status %s and the debug bit truthfully', async (tcbStatus) => {
      const quote = await new SimulatedTdxQuoteProvider({ authority, tcbStatus, debug: true }).generateQuote(reportData);
      const result = await verifyQuote(quote, undefined, nowSecs);
      expect(result.status).toBe(tcbStatus);
      expect(result.td?.debug).toBe(true);
    });

  it('rejects a rogue root, an expired PCK and any tampering', async () => {
    const rogue = await new SimulatedTdxQuoteProvider({ authority: SimulatedTdxAuthority.create() }).generateQuote(reportData);
    await expect(verifyQuote(rogue, undefined, nowSecs)).rejects.toThrow('not issued by the pinned root');

    const pck = authority.issuePck({ notBeforeMs: Date.now() - 48 * HOUR_MS, notAfterMs: Date.now() - 24 * HOUR_MS });
    const expired = await new SimulatedTdxQuoteProvider({ authority, pck }).generateQuote(reportData);
    await expect(verifyQuote(expired, undefined, nowSecs)).rejects.toThrow('validity window');
    await expect(verifyQuote(expired, undefined, nowSecs - 30 * 3600)).resolves.toMatchObject({ status: 'UpToDate' });

    const good = await new SimulatedTdxQuoteProvider({ authority, tcbStatus: 'OutOfDate' }).generateQuote(reportData);
    const altered = (offset: number, value: number): Uint8Array => {
      const copy = Uint8Array.from(good);
      copy[offset] = value;
      return copy;
    };
    await expect(verifyQuote(altered(10, 0), undefined, nowSecs)).rejects.toThrow('signature invalid'); // TCB upgrade
    await expect(verifyQuote(altered(300, good[300]! ^ 1), undefined, nowSecs)).rejects.toThrow('signature invalid');
    await expect(verifyQuote(altered(0, 0), undefined, nowSecs)).rejects.toThrow('magic');
    await expect(verifyQuote(altered(5, 5), undefined, nowSecs)).rejects.toThrow('version');
    await expect(verifyQuote(altered(9, 0), undefined, nowSecs)).rejects.toThrow('TEE type');
    await expect(verifyQuote(altered(10, 5), undefined, nowSecs)).rejects.toThrow('TCB status');
    await expect(verifyQuote(concatBytes(good, Buffer.of(0)), undefined, nowSecs)).rejects.toThrow('trailing bytes');
    await expect(verifyQuote(good.subarray(0, -1), undefined, nowSecs)).rejects.toThrow('truncated');
    await expect(verifyQuote(new Uint8Array(0), undefined, nowSecs)).rejects.toThrow(QuoteVerificationError);
  });
});

// ---------------------------------------------------------------------------
// TLS fixtures & egress
// ---------------------------------------------------------------------------

describe('TLS 1.3 pinned egress (real sockets)', () => {
  const ANTHROPIC_KEY = 'sk-ant-SUPERSECRET-anthropic-0123456789';
  const OPENAI_KEY = 'sk-SUPERSECRET-openai-0123456789';
  const now = Date.now();
  let cluster: MockUpstreamCluster;

  beforeAll(async () => {
    cluster = await MockUpstreamCluster.start(createCaFixtures(now));
  }, 30_000);
  afterAll(() => cluster?.stop());
  beforeEach(() => {
    const { anthropic, openai, expiredAnthropic, rogue, redirectTrap, badSct } = cluster;
    for (const server of [anthropic, openai, expiredAnthropic, rogue, redirectTrap, ...Object.values(badSct)]) server.reset();
  });

  const client = (anthropic?: MockTlsServer, options: Partial<PinnedEgressClientOptions> = {}) =>
    new PinnedEgressClient({
      trustBundle: cluster.trustBundle,
      upstreamApiKeys: { anthropic: ANTHROPIC_KEY, openai: OPENAI_KEY },
      buildFloorTs: now - 72 * HOUR_MS,
      connectTargets: cluster.connectTargets(anthropic),
      ...options,
    });

  /** Waits until the client has hung up, so that a late byte would still be counted. */
  const expectNothingReceived = async (server: MockTlsServer): Promise<void> => {
    await server.allClientsGone();
    expect(server.receivedBytes).toBe(0);
    expect(server.requests).toHaveLength(0);
  };

  const anthropicReq = (stream = false, extra: Partial<PinnedEgressRequest> = {}): PinnedEgressRequest => ({
    upstreamId: 'anthropic',
    path: '/v1/messages',
    stream,
    bodyBytes: utf8Bytes(JSON.stringify({
      model: 'claude-opus-4-6', max_tokens: 100, stream, messages: [{ role: 'user', content: 'hi' }],
    })),
    ...extra,
  });
  const openaiReq = (path: string, stream = false, extra: Partial<PinnedEgressRequest> = {}): PinnedEgressRequest => ({
    upstreamId: 'openai',
    path,
    stream,
    bodyBytes: utf8Bytes(JSON.stringify({ model: 'gpt-5.2', store: false, stream, messages: [] })),
    ...extra,
  });

  describe('fixtures', () => {
    it('mints real three-tier chains with the specified validity windows', () => {
      const { trusted, rogue } = cluster.fixtures;
      const root = new X509Certificate(trusted.rootCertPem);
      const intermediate = new X509Certificate(trusted.intermediateCertPem);
      expect(root.verify(root.publicKey)).toBe(true);
      expect(intermediate.verify(root.publicKey)).toBe(true);
      for (const id of [trusted.anthropic, trusted.openai, trusted.expiredAnthropic]) {
        const leaf = new X509Certificate(id.leaf.certPem);
        expect(leaf.verify(intermediate.publicKey)).toBe(true);
        expect(leaf.subjectAltName).toBe(`DNS:${id.host}`);
        expect(leaf.publicKey.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
      }
      const toSecond = (ms: number) => Math.floor(ms / 1000) * 1000;
      expect(trusted.anthropic.leaf).toMatchObject({
        notBeforeMs: toSecond(now - HOUR_MS), notAfterMs: toSecond(now + 24 * HOUR_MS),
      });
      expect(trusted.expiredAnthropic.leaf).toMatchObject({
        notBeforeMs: toSecond(now - 48 * HOUR_MS), notAfterMs: toSecond(now - 24 * HOUR_MS),
      });
      expect(new X509Certificate(rogue.anthropic.leaf.certPem).verify(intermediate.publicKey)).toBe(false);
    });

    it('publishes no private keys in the trust bundle and hashes it deterministically', () => {
      expect(JSON.stringify(cluster.trustBundle)).not.toContain('PRIVATE KEY');
      expect(computeTlsTrustBundleHash(cluster.trustBundle))
        .toBe(sha256Hex(utf8Bytes(canonicalJcs(cluster.trustBundle))));
    });

    it('counts only distinct, allowed, correctly signed SCTs', () => {
      const { ctLogs, trusted, badSct } = cluster.fixtures;
      const [alpha, beta] = [ctLogs[0]!, ctLogs[1]!];
      const { tbsWithoutSctDer: tbs } = extractCertSctBundle(trusted.anthropic.leaf.certDer);
      const { tbsWithoutSctDer: otherTbs } = extractCertSctBundle(trusted.openai.leaf.certDer);
      const check = (sctBundle: Uint8Array, allowed = ['ct-log-alpha', 'ct-log-beta']) =>
        verifySctBundle({ sctBundle, tbsWithoutSctDer: tbs, ctLogs, allowedCtLogIds: allowed, nowMs: now });
      expect(check(signSctBundle(tbs, now, [beta, alpha]))).toEqual(['ct-log-alpha', 'ct-log-beta']);
      expect(check(signSctBundle(tbs, now, [alpha, alpha]))).toEqual(['ct-log-alpha']);
      expect(check(signSctBundle(tbs, now, [alpha, beta]), ['ct-log-beta'])).toEqual(['ct-log-beta']);
      expect(check(signSctBundle(otherTbs, now, ctLogs))).toEqual([]);
      expect(check(signSctBundle(tbs, now + HOUR_MS, ctLogs))).toEqual([]); // future-dated
      expect(check(extractCertSctBundle(badSct.forgedSctAnthropic.leaf.certDer).sctBundle!)).toEqual([]);
      expect(check(utf8Bytes('not JSON!'))).toEqual([]);
    });

    it('embeds the SCTs in the leaf: only the intended fixtures lack them', () => {
      const { trusted, rogue, badSct, ctLogs } = cluster.fixtures;
      const count = ({ leaf }: ServerIdentity) => verifyCertScts({
        leafCertDer: leaf.certDer, ctLogs, allowedCtLogIds: ['ct-log-alpha', 'ct-log-beta'], nowMs: now,
      }).length;
      for (const id of [trusted.anthropic, trusted.openai, trusted.expiredAnthropic, trusted.cloudIam, trusted.oauthToken]) expect(count(id)).toBe(2);
      expect(count(rogue.anthropic)).toBe(0);
      expect(Object.fromEntries(Object.entries(badSct).map(([name, id]) => [name, count(id)]))).toEqual({
        noSctAnthropic: 0, singleSctAnthropic: 1, forgedSctAnthropic: 0, noSctOAuth: 0, forgedSctOAuth: 0, wrongCertSctOAuth: 0,
      });
      // The precertificate had no extension to strip, so its TBS is returned as it is.
      expect(extractCertSctBundle(badSct.noSctAnthropic.leaf.certDer).sctBundle).toBeUndefined();
      expect(SCT_CERT_OID).toBe('1.3.6.1.4.1.11129.2.4.2');
    });

    describe('extractCertSctBundle', () => {
      const tlv = (tag: number, ...content: Uint8Array[]): Buffer => {
        const body = Buffer.concat(content);
        const length = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
        return Buffer.concat([Buffer.of(tag, ...length), body]);
      };
      const SCT_OID = Buffer.from('060a2b06010401d679020402', 'hex');
      const sct = tlv(0x30, SCT_OID, tlv(0x04, tlv(0x04, utf8Bytes('scts'))));
      const other = tlv(0x30, Buffer.from('0603551d13', 'hex'), Buffer.of(0x01, 0x01, 0xff), tlv(0x04, Buffer.of(0x30, 0x00)));
      const large = tlv(0x30, Buffer.from('0603551d11', 'hex'), tlv(0x04, Buffer.alloc(300, 7)));
      const serial = tlv(0x02, Buffer.of(5));
      const tbs = (...extensions: Buffer[]) => tlv(0x30, serial, tlv(0xa3, tlv(0x30, ...extensions)));
      const cert = (tbsDer: Buffer) => tlv(0x30, tbsDer, tlv(0x30), tlv(0x03, Buffer.of(0)));

      it('strips the extension wherever it stands and corrects every length', () => {
        for (const extensions of [[sct, other, large], [other, sct, large], [other, large, sct]]) {
          expect(extractCertSctBundle(cert(tbs(...extensions)))).toEqual({ sctBundle: utf8Bytes('scts'), tbsWithoutSctDer: tbs(other, large) });
        }
        expect(extractCertSctBundle(cert(tbs(sct, other))).tbsWithoutSctDer).toEqual(tbs(other)); // short lengths again
        expect(extractCertSctBundle(cert(tbs(sct))).tbsWithoutSctDer).toEqual(tlv(0x30, serial)); // no empty [3]
        expect(extractCertSctBundle(cert(tbs(other)))).toEqual({ tbsWithoutSctDer: tbs(other) });
      });

      it('refuses duplicates and anything that is not strict DER', () => {
        const good = cert(tbs(other, sct));
        const bad: Array<[string, Buffer]> = [
          ['duplicate SCT extension', cert(tbs(sct, other, sct))],
          ['duplicate other extension', cert(tbs(other, sct, other))],
          ['trailing byte', Buffer.concat([good, Buffer.of(0)])],
          ['truncated', good.subarray(0, -1)],
          ['empty', Buffer.alloc(0)],
          ['indefinite length', Buffer.concat([Buffer.of(0x30, 0x80), good.subarray(2), Buffer.of(0, 0)])],
          ['non-minimal length', Buffer.concat([Buffer.of(0x30, 0x81), good.subarray(1)])],
          ['length with a leading zero', Buffer.concat([Buffer.of(0x30, 0x82, 0x00), good.subarray(1)])],
          ['two [3] elements', cert(tlv(0x30, serial, tlv(0xa3, tlv(0x30, sct)), tlv(0xa3, tlv(0x30, other))))],
          ['field after [3]', cert(tlv(0x30, serial, tlv(0xa3, tlv(0x30, sct)), serial))],
          ['value not an OCTET STRING', cert(tbs(tlv(0x30, SCT_OID, tlv(0x04, tlv(0x0c, utf8Bytes('scts'))))))],
          ['two values', cert(tbs(tlv(0x30, SCT_OID, tlv(0x04, tlv(0x04), tlv(0x04)))))],
          ['only two certificate fields', tlv(0x30, tbs(sct), tlv(0x30))],
        ];
        expect(good.length).toBeLessThan(0x82);
        expect(() => extractCertSctBundle(good)).not.toThrow(); // control
        const rules = { ctLogs: cluster.fixtures.ctLogs, allowedCtLogIds: ['ct-log-alpha'], nowMs: now };
        for (const [what, der] of bad) {
          expect(() => extractCertSctBundle(der), what).toThrow(TypeError);
          expect(verifyCertScts({ ...rules, leafCertDer: der }), what).toEqual([]);
        }
      });
    });
  });

  describe('happy paths', () => {
    it('Anthropic JSON: full provenance, usage and private key injection', async () => {
      cluster.anthropic.enqueue({ usage: { freshInputTokens: 100, cachedInputTokens: 40, outputTokens: 7 } });
      const result = await client().request(anthropicReq());
      const { trusted } = cluster.fixtures;
      expect(result).toMatchObject({
        httpStatus: 200,
        servedModel: 'claude-opus-4-6',
        upstreamRequestId: 'msg_mock_1',
        extractedText: 'Hello from the real upstream.',
        usage: { inputTokens: 140, freshInputTokens: 100, cachedInputTokens: 40, outputTokens: 7 },
        usageAuthoritative: true,
        streamCompletedCleanly: true,
        isSse: false,
      });
      expect(result.scrubbedErrorCode).toBeUndefined();
      expect(result.upstreamRespHash).toBe(sha256Hex(result.body));
      expect(result.tls).toEqual({
        tlsVersion: 'TLSv1.3',
        tlsCipher: expect.stringMatching(/^TLS_/),
        leafCertSha256: getCertSha256(trusted.anthropic.leaf.certPem),
        leafSpkiSha256: getCertSpkiSha256(trusted.anthropic.leaf.certPem),
        issuerSpkiSha256: getCertSpkiSha256(trusted.intermediateCertPem),
        leafCertNotBeforeMs: trusted.anthropic.leaf.notBeforeMs,
        leafCertNotAfterMs: trusted.anthropic.leaf.notAfterMs,
        sctCount: 2,
        ctLogIds: ['ct-log-alpha', 'ct-log-beta'],
      });
      const [seen] = cluster.anthropic.requests;
      expect(seen?.headers).toMatchObject({
        host: ANTHROPIC_HOST, 'x-api-key': ANTHROPIC_KEY, 'accept-encoding': 'identity',
      });
      expect(seen?.headers.authorization).toBeUndefined();
    });

    it('Anthropic SSE: streams live and reads authoritative usage', async () => {
      cluster.anthropic.enqueue({ chunkDelayMs: 15, usage: { freshInputTokens: 30, cachedInputTokens: 5, outputTokens: 9 } });
      const chunks: Buffer[] = [];
      const arrivals: number[] = [];
      const result = await client().request(anthropicReq(true, {
        onChunk: (c) => { chunks.push(c); arrivals.push(performance.now()); },
      }));
      expect(result).toMatchObject({
        isSse: true, streamCompletedCleanly: true, servedModel: 'claude-opus-4-6',
        extractedText: 'Hello from the real upstream.',
        usage: { inputTokens: 35, freshInputTokens: 30, cachedInputTokens: 5, outputTokens: 9 },
      });
      expect(chunks.length).toBeGreaterThanOrEqual(5);
      expect(arrivals.at(-1)! - arrivals[0]!).toBeGreaterThan(40); // not buffered until the end
      expect(Buffer.concat(chunks)).toEqual(result.body);
      expect(result.upstreamRespHash).toBe(sha256Hex(result.body));
    });

    it('parses SSE split at arbitrary byte positions, including inside UTF-8', async () => {
      cluster.anthropic.enqueue({ textChunks: ['héllo ', '世界 ', '😀'], splitWriteBytes: 3 });
      const chunks: Buffer[] = [];
      const result = await client().request(anthropicReq(true, { onChunk: (c) => chunks.push(c) }));
      expect(result.streamCompletedCleanly).toBe(true);
      expect(result.extractedText).toBe('héllo 世界 😀');
      expect(Buffer.concat(chunks)).toEqual(result.body);
      for (const chunk of chunks) expect(chunk.toString('utf8').endsWith('\n\n')).toBe(true);
    });

    it.each(['/v1/chat/completions', '/v1/responses'])('OpenAI %s: JSON and SSE', async (path) => {
      const usage = { freshInputTokens: 60, cachedInputTokens: 20, outputTokens: 11 };
      cluster.openai.enqueue({ usage }, { usage });
      const json = await client().request(openaiReq(path));
      const chunks: Buffer[] = [];
      const sse = await client().request(openaiReq(path, true, { onChunk: (c) => chunks.push(c) }));
      for (const result of [json, sse]) {
        expect(result).toMatchObject({
          httpStatus: 200, servedModel: 'gpt-5.2', extractedText: 'Hello from the real upstream.',
          usage: { inputTokens: 80, freshInputTokens: 60, cachedInputTokens: 20, outputTokens: 11 },
          usageAuthoritative: true, streamCompletedCleanly: true,
        });
        expect(result.upstreamRequestId).toMatch(/_mock_/);
      }
      const transcript = Buffer.concat(chunks).toString();
      if (path === '/v1/responses') {
        expect(transcript).toMatch(/event: response\.completed\ndata: \{"type":"response\.completed".*\}\n\n$/);
        expect(transcript).not.toContain('[DONE]');
      } else {
        expect(transcript).toMatch(/data: \[DONE\]\n\n$/);
      }
      expect(cluster.openai.receivedStoreFields).toEqual([false, false]);
      expect(cluster.openai.requests[0]?.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
      expect(cluster.openai.requests[0]?.headers['x-api-key']).toBeUndefined();
    });

    const endpoints = [
      { path: '/v1/messages', request: (stream: boolean) => anthropicReq(stream), server: () => cluster.anthropic },
      { path: '/v1/chat/completions', request: (stream: boolean) => openaiReq('/v1/chat/completions', stream), server: () => cluster.openai },
      { path: '/v1/responses', request: (stream: boolean) => openaiReq('/v1/responses', stream), server: () => cluster.openai },
    ];

    it.each(endpoints)('$path SSE without its own terminal event is truncated, even after a clean EOF', async ({ request, server }) => {
      server().enqueue({ omitTerminalEvent: true });
      expect(await client().request(request(true))).toMatchObject({
        httpStatus: 200, streamCompletedCleanly: false, scrubbedErrorCode: 'UPSTREAM_TRUNCATED',
      });
    });

    it.each(endpoints)('$path: only two reported integer counts make usage authoritative', async ({ path, request, server }) => {
      const [input, output] = path === '/v1/chat/completions' ? ['prompt_tokens', 'completion_tokens'] : ['input_tokens', 'output_tokens'];
      for (const stream of [false, true]) {
        for (const [rawUsage, authoritative] of [
          [{}, false], [{ [input!]: 5 }, false], [{ [output!]: 5 }, false], [{ [input!]: 5, [output!]: null }, false],
          [{ [input!]: 5, [output!]: 0 }, true],
        ] as const) {
          server().enqueue({ rawUsage });
          const result = await client().request(request(stream));
          expect([stream, rawUsage, result.streamCompletedCleanly, result.usageAuthoritative]).toEqual([stream, rawUsage, true, authoritative]);
        }
        for (const bad of ['5', -1, 1.5]) {
          server().enqueue({ rawUsage: { [input!]: bad, [output!]: 5 } });
          expect(await client().request(request(stream))).toMatchObject({ streamCompletedCleanly: false, scrubbedErrorCode: 'UPSTREAM_SERVER_ERROR' });
        }
      }
    });

    it('reports the model that was actually served on a silent downgrade', async () => {
      cluster.anthropic.enqueue({ model: 'claude-haiku-4-5' });
      expect((await client().request(anthropicReq())).servedModel).toBe('claude-haiku-4-5');
    });
  });

  describe('trust enforcement', () => {
    it('rejects the rogue MITM before any HTTP byte is sent', async () => {
      await expect(client(cluster.rogue).request(anthropicReq()))
        .rejects.toMatchObject({ code: 'UPSTREAM_TLS_FAILED' });
      // A rolled-back clock disables only OpenSSL's date verdict, not chain trust.
      await expect(client(cluster.rogue, { simulatedEnclaveClockMs: now }).request(anthropicReq()))
        .rejects.toMatchObject({ code: 'UPSTREAM_TLS_FAILED' });
      await expectNothingReceived(cluster.rogue);
    });

    it('rejects the rogue MITM in a process started with NODE_EXTRA_CA_CERTS', async () => {
      // Node reads the variable once at startup, so only a child process tests it for real.
      const dir = mkdtempSync(join(tmpdir(), 'antseed-poc-extra-ca-'));
      try {
        const caPath = join(dir, 'rogue-root.pem');
        writeFileSync(caPath, cluster.fixtures.rogue.rootCertPem);
        const configPath = join(dir, 'config.json');
        writeFileSync(configPath, JSON.stringify({
          trustBundle: cluster.trustBundle,
          upstreamApiKeys: { anthropic: ANTHROPIC_KEY },
          buildFloorTs: now - 72 * HOUR_MS,
          connectTargets: { anthropic: cluster.rogue.connectTarget },
        }));
        const script = `
          import https from 'node:https';
          import { readFileSync } from 'node:fs';
          const { PinnedEgressClient } = await import(${JSON.stringify(new URL('../src/tls/pinned-egress.ts', import.meta.url).href)});
          const options = JSON.parse(readFileSync(${JSON.stringify(configPath)}, 'utf8'));
          const { address, port } = options.connectTargets.anthropic;
          const control = await new Promise((resolve) => {
            https.get({ host: address, port, servername: '${ANTHROPIC_HOST}', path: '/control' }, (res) => {
              res.resume();
              resolve('trusted:' + res.statusCode);
            }).on('error', (e) => resolve(e.code));
          });
          const pinned = await new PinnedEgressClient(options)
            .request({ upstreamId: 'anthropic', path: '/v1/messages', stream: false, bodyBytes: Buffer.from('{}') })
            .then(() => 'ACCEPTED', (e) => e.code);
          console.log(JSON.stringify({ control, pinned }));
        `;
        const { stdout } = await promisify(execFile)(
          process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
          {
            cwd: fileURLToPath(new URL('..', import.meta.url)),
            env: { ...process.env, NODE_EXTRA_CA_CERTS: caPath },
          },
        );
        // The control proves the variable took effect: a default client trusts the attacker.
        expect(JSON.parse(stdout)).toEqual({ control: 'trusted:404', pinned: 'UPSTREAM_TLS_FAILED' });
        expect(cluster.rogue.requests.map((r) => r.path)).toEqual(['/control']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it('rejects a wrong hostname and an unpinned issuer before any HTTP byte is sent', async () => {
      await expect(client(cluster.openai).request(anthropicReq())).rejects.toMatchObject({ code: 'UPSTREAM_TLS_FAILED' });
      await expectNothingReceived(cluster.openai);

      const trustBundle = structuredClone(cluster.trustBundle);
      trustBundle.upstreams[0]!.issuerSpkiPins = [hex32('00')];
      await expect(client(undefined, { trustBundle }).request(anthropicReq()))
        .rejects.toMatchObject({ code: 'UPSTREAM_TLS_FAILED', reason: 'issuer SPKI not pinned' });
      await expectNothingReceived(cluster.anthropic);
    });

    it.each(['noSctAnthropic', 'singleSctAnthropic', 'forgedSctAnthropic'] as const)(
      'requires two valid SCTs in the certificate before any HTTP byte is sent: %s', async (name) => {
        const server = cluster.badSct[name];
        const error = await client(server).request(anthropicReq()).catch((e: unknown) => e);
        expect(error).toMatchObject({ code: 'UPSTREAM_TLS_FAILED', reason: 'insufficient valid SCTs', requestTransmitted: false });
        await expectNothingReceived(server);

        // Control: nothing but the SCT rule refuses this server, and the byte counter works.
        const lenient = structuredClone(cluster.trustBundle);
        lenient.upstreams[0]!.minSctCount = 0;
        expect((await client(server, { trustBundle: lenient }).request(anthropicReq())).httpStatus).toBe(200);
        expect(server.receivedBytes).toBeGreaterThan(anthropicReq().bodyBytes.length);
      });

    it('checks an IP literal against the IP names of the certificate', async () => {
      const validity = { notBeforeMs: now - HOUR_MS, notAfterMs: now + HOUR_MS };
      const root = mintCertificate({ commonName: 'IpRoot', profile: 'root', ...validity });
      const issuer = mintCertificate({ commonName: 'IpIntermediate', profile: 'intermediate', issuer: root, ...validity });
      const leaf = mintCertificate({ commonName: 'ip', profile: 'leaf', issuer, dnsName: 'ip.example,IP:127.0.0.1,IP:::1', ...validity });
      const server = new AnthropicMockServer({ host: '127.0.0.1', leaf, chainPem: `${leaf.certPem.trimEnd()}\n${issuer.certPem}` });
      await server.start();
      try {
        const send = (host: string) => {
          const trustBundle = structuredClone(cluster.trustBundle);
          Object.assign(trustBundle.upstreams[0]!, {
            host, rootCertPem: root.certPem, issuerSpkiPins: [getCertSpkiSha256(issuer.certPem)], minSctCount: 0,
          });
          return client(server, { trustBundle }).request(anthropicReq());
        };
        for (const [host, header] of [['127.0.0.1', '127.0.0.1'], ['::1', '[::1]']] as const) {
          expect((await send(host)).httpStatus).toBe(200);
          expect(server.requests.at(-1)!.headers.host).toBe(header);
        }
        server.reset();
        await expect(send('127.0.0.2')).rejects.toMatchObject({ code: 'UPSTREAM_TLS_FAILED', requestTransmitted: false });
        await expectNothingReceived(server);
      } finally {
        await server.stop();
      }
    });

    it('rejects an expired trusted leaf now, and records its real dates under a rolled-back clock', async () => {
      await expect(client(cluster.expiredAnthropic).request(anthropicReq()))
        .rejects.toMatchObject({ code: 'UPSTREAM_TLS_FAILED', reason: 'CERT_HAS_EXPIRED' });
      await expectNothingReceived(cluster.expiredAnthropic);

      const rolledBack = { simulatedEnclaveClockMs: now - 30 * HOUR_MS };
      const result = await client(cluster.expiredAnthropic, rolledBack).request(anthropicReq());
      const { leaf } = cluster.fixtures.trusted.expiredAnthropic;
      expect(result.streamCompletedCleanly).toBe(true);
      expect(result.tls).toMatchObject({
        leafCertNotBeforeMs: leaf.notBeforeMs, leafCertNotAfterMs: leaf.notAfterMs, sctCount: 2,
      });
      expect(result.tls.leafCertNotAfterMs).toBeLessThan(Date.now()); // what Algorithm B will catch
      expect(result.startedAtMs).toBeLessThan(result.tls.leafCertNotAfterMs);

      // Validity is really judged by the simulated clock: the current leaf is not valid yet there.
      await expect(client(cluster.anthropic, rolledBack).request(anthropicReq()))
        .rejects.toMatchObject({ reason: 'certificate outside its validity window' });
      await expect(client(cluster.expiredAnthropic, { simulatedEnclaveClockMs: now }).request(anthropicReq()))
        .rejects.toMatchObject({ reason: 'certificate outside its validity window' });
      await expect(client(cluster.expiredAnthropic, { ...rolledBack, buildFloorTs: now }).request(anthropicReq()))
        .rejects.toMatchObject({ reason: 'enclave clock is before the build floor' });
    });
  });

  describe('protocol hygiene', () => {
    it('refuses redirects without following them', async () => {
      await expect(client(cluster.redirectTrap).request(anthropicReq()))
        .rejects.toMatchObject({ code: 'UPSTREAM_POLICY_DENIED', reason: 'redirect refused' });
      expect(cluster.redirectTrap.requests).toHaveLength(1);
    });

    it.each([
      '/v1/complete', '/v1/messages?x=1', '/v1/messages#f', '/v1/../v1/messages', '/v1/messages\r\nX-Evil: 1', '',
    ])('refuses path %j without connecting', async (path) => {
      await expect(client().request(anthropicReq(false, { path })))
        .rejects.toMatchObject({ code: 'UPSTREAM_POLICY_DENIED' });
      expect(cluster.anthropic.requests).toEqual([]);
    });

    it('refuses unknown upstreams, missing keys and header-injecting keys', async () => {
      await expect(client().request(anthropicReq(false, { upstreamId: 'evil' })))
        .rejects.toMatchObject({ code: 'UPSTREAM_POLICY_DENIED' });
      for (const upstreamApiKeys of [{}, { anthropic: 'k\r\nX-Evil: 1' }] as Array<Record<string, string>>) {
        await expect(client(undefined, { upstreamApiKeys }).request(anthropicReq()))
          .rejects.toMatchObject({ code: 'UPSTREAM_AUTH_FAILED' });
      }
      expect(cluster.anthropic.requests).toEqual([]);
    });

    it.each([false, true])('refuses gzip responses (stream=%s)', async (stream) => {
      cluster.anthropic.enqueue({ gzip: true });
      await expect(client().request(anthropicReq(stream)))
        .rejects.toMatchObject({ code: 'UPSTREAM_POLICY_DENIED', reason: 'non-identity content encoding refused' });
    });
  });

  describe('streaming faults and scrubbing', () => {
    it('ignores 10 KB of SSE comment padding in usage and text', async () => {
      const plain = await client().request(anthropicReq(true));
      cluster.anthropic.enqueue({ keepaliveBytes: 10 * 1024 });
      const padded = await client().request(anthropicReq(true));
      expect(padded.body.length).toBeGreaterThan(plain.body.length + 10 * 1024 - 1);
      expect(padded.usage).toEqual(plain.usage);
      expect(padded.extractedText).toBe(plain.extractedText);
      expect(padded.streamCompletedCleanly).toBe(true);
    });

    it('marks a mid-stream TCP reset as truncated', async () => {
      cluster.anthropic.enqueue({ resetAfterDeltas: 2 });
      const chunks: Buffer[] = [];
      const result = await client().request(anthropicReq(true, { onChunk: (c) => chunks.push(c) }));
      expect(result.streamCompletedCleanly).toBe(false);
      expect(result.scrubbedErrorCode).toBe('UPSTREAM_TRUNCATED');
      expect(result.extractedText).toBe('Hello from');
      expect(Buffer.concat(chunks)).toEqual(result.body);
    });

    it('marks a clean EOF without the terminal event as truncated', async () => {
      cluster.anthropic.enqueue({ omitTerminalEvent: true });
      cluster.openai.enqueue({ omitTerminalEvent: true });
      for (const req of [anthropicReq(true), openaiReq('/v1/chat/completions', true)]) {
        expect(await client().request(req))
          .toMatchObject({ streamCompletedCleanly: false, scrubbedErrorCode: 'UPSTREAM_TRUNCATED' });
      }
    });

    it('times out a stalled stream', async () => {
      cluster.anthropic.enqueue({ chunkDelayMs: 400 });
      expect(await client().request(anthropicReq(true, { timeoutMs: 250 })))
        .toMatchObject({ streamCompletedCleanly: false, scrubbedErrorCode: 'UPSTREAM_TIMEOUT' });
    });

    it('propagates an error thrown by onChunk', async () => {
      await expect(client().request(anthropicReq(true, { onChunk: () => { throw new Error('sink closed'); } })))
        .rejects.toThrow('sink closed');
    });

    it.each([
      [400, 'UPSTREAM_BAD_REQUEST'], [401, 'UPSTREAM_AUTH_FAILED'], [429, 'UPSTREAM_RATE_LIMITED'],
      [500, 'UPSTREAM_SERVER_ERROR'], [503, 'UPSTREAM_OVERLOADED'],
    ])('scrubs a %i that echoes the API key to %s', async (errorStatus, code) => {
      cluster.anthropic.enqueue({ errorStatus, echoCredential: true });
      cluster.openai.enqueue({ errorStatus, echoCredential: true });
      for (const [req, key] of [
        [anthropicReq(), ANTHROPIC_KEY], [openaiReq('/v1/responses'), OPENAI_KEY],
      ] as const) {
        const result = await client().request(req);
        expect(result).toMatchObject({
          httpStatus: errorStatus, scrubbedErrorCode: code, streamCompletedCleanly: false, extractedText: '',
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, freshInputTokens: 0 },
        });
        expect(result.body).toHaveLength(0);
        const dump = JSON.stringify(result);
        expect(dump).not.toContain(key);
        expect(dump).not.toContain('upstream error');
      }
    });

    it.each([undefined, 5])('withholds an in-stream error event echoing the key (split=%s)', async (splitWriteBytes) => {
      cluster.anthropic.enqueue({ errorEventAfterDeltas: 2, splitWriteBytes });
      const chunks: Buffer[] = [];
      const result = await client().request(anthropicReq(true, { onChunk: (c) => chunks.push(c) }));
      expect(result).toMatchObject({ streamCompletedCleanly: false, scrubbedErrorCode: 'UPSTREAM_SERVER_ERROR' });
      expect(result.extractedText).toBe('Hello from');
      for (const bytes of [Buffer.concat(chunks), result.body]) {
        expect(bytes.toString()).not.toContain('SUPERSECRET');
        expect(bytes.toString()).not.toContain('event: error');
      }
    });

    it('never exposes API keys through the client object', () => {
      const c = client();
      expect(JSON.stringify(c)).not.toContain('SUPERSECRET');
      expect(Object.values(c as unknown as Record<string, unknown>)).toEqual([]);
    });
  });
});
