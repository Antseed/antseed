import {
  constants,
  createDecipheriv,
  createHash,
  createHmac,
  generateKeyPairSync,
  privateDecrypt,
  sign,
  type KeyObject,
} from 'node:crypto';
import type { PlatformEvidence, PlatformIdentity, PlatformReference } from './platform-attestation.js';
import { PLATFORM_BOOT_PCRS, PLATFORM_QUOTE_PCRS, platformChipId } from './platform-attestation.js';
import { SEALED_SPARK_PROOF, type SealedSparkReference, type WorkerProofChallenge, type WorkerProofClaim } from './worker-proof.js';
import { certificate, der, extension, seq, toPem } from './x509-testing.js';

/**
 * A stand-in for a sealed machine, its TPM and the chip maker's CA, for tests
 * only. Every file, value and certificate is synthetic.
 */

export interface TestLogFile {
  path: string;
  /** Stands in for the file's content. */
  content?: string;
  executed?: boolean;
  /** Logged as a measurement violation instead of a digest. */
  violation?: boolean;
}

export interface TestPlatformOptions {
  /** When the CA and endorsement certificates start being valid (each for 365 days); an hour ago by default. */
  created?: Date;
  /** TPMA_OBJECT of the attestation key. */
  akAttributes?: number;
  /** Size of the endorsement key; 2048 by default. */
  ekModulusLength?: number;}

export interface TestQuoteOptions {
  nonce: string;
  secret: Buffer;
  files?: TestLogFile[];
  /** Values the quote covers instead of the machine's own. */
  pcrs?: Record<string, string>;
  selection?: readonly number[];
  /** The service public key (65-byte point) this boot recorded, instead of the machine's own. */
  serviceKey?: Uint8Array;
  /** The receipt-signing public key this boot recorded with it, instead of the machine's own. */
  signingKey?: Uint8Array;
}

export const TEST_PLATFORM_FILES: readonly TestLogFile[] = [
  { path: 'boot_aggregate' },
  { path: '/usr/bin/example-server', executed: true },
  { path: '/etc/example.conf' },
  { path: '/var/lib/example/state' },
];

const sha256 = (...parts: Uint8Array[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
};
const hmac = (key: Uint8Array, ...parts: Uint8Array[]) => {
  const mac = createHmac('sha256', key);
  for (const part of parts) mac.update(part);
  return mac.digest();
};
const be = (value: number, bytes: number) => {
  const out = Buffer.alloc(bytes);
  out.writeUIntBE(value, 0, bytes);
  return out;
};
const le32 = (value: number) => {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
};
const sized = (value: Uint8Array) => Buffer.concat([be(value.length, 2), value]);

const fileDigest = (file: TestLogFile) => sha256(Buffer.from(file.content ?? file.path));

/** The reference entry of a test file. */
export function testReferenceEntry(file: TestLogFile): [string, string, boolean] {
  return [file.path, `sha256:${fileDigest(file).toString('hex')}`, file.executed ?? false];
}

/** An ima-ng log and the PCR 10 and 12 values it leads to. */
export function testImaLog(files: readonly TestLogFile[]): { log: string; pcrs: Record<'10' | '12', string> } {
  const running: Record<'10' | '12', Buffer> = { '10': Buffer.alloc(32), '12': Buffer.alloc(32) };
  const lines = files.map((file) => {
    const pcr = file.executed ? '12' : '10';
    const digest = file.violation ? Buffer.alloc(32) : fileDigest(file);
    const field = Buffer.concat([Buffer.from('sha256:\0'), digest]);
    const name = Buffer.from(`${file.path}\0`);
    const entry = sha256(le32(field.length), field, le32(name.length), name);
    running[pcr] = sha256(running[pcr], file.violation ? Buffer.alloc(32, 0xff) : entry);
    const template = file.violation ? '0'.repeat(64) : entry.toString('hex');
    return `${pcr} ${template} ima-ng sha256:${digest.toString('hex')} ${file.path}\n`;
  });
  return { log: lines.join(''), pcrs: { '10': running['10'].toString('hex'), '12': running['12'].toString('hex') } };
}

const jwkPoint = (key: KeyObject) => {
  const { x, y } = key.export({ format: 'jwk' });
  return [Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')] as const;
};

export function createTestPlatform(options: TestPlatformOptions = {}) {
  const created = options.created ?? new Date(Date.now() - 3600_000);
  const ec = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const constraints = (ca: boolean) =>
    extension('2.5.29.19', seq(...(ca ? [der(0x01, Buffer.from([0xff]))] : [])), true);
  const rootKeys = ec();
  const intermediateKeys = ec();
  const ek = generateKeyPairSync('rsa', { modulusLength: options.ekModulusLength ?? 2048 });
  const ak = ec();
  const root = certificate('Test TPM Root', 'Test TPM Root', rootKeys.publicKey, rootKeys.privateKey, [constraints(true)], created, 1);
  const intermediate = certificate('Test TPM CA', 'Test TPM Root', intermediateKeys.publicKey, rootKeys.privateKey, [constraints(true)], created, 2);
  const ekCertificate = certificate('Test TPM', 'Test TPM CA', ek.publicKey, intermediateKeys.privateKey, [constraints(false)], created, 3);

  const [x, y] = jwkPoint(ak.publicKey);
  const akArea = Buffer.concat([
    be(0x23, 2), be(0x0b, 2), be(options.akAttributes ?? 0x00050072, 4), sized(Buffer.alloc(0)),
    be(0x10, 2), be(0x18, 2), be(0x0b, 2), be(0x03, 2), be(0x10, 2),
    sized(x), sized(y),
  ]);
  const akName = Buffer.concat([be(0x0b, 2), sha256(akArea)]);

  const serviceKey = Buffer.concat([Buffer.from([4]), ...jwkPoint(ec().publicKey)]);
  const signing = ec();
  const signingKey = Buffer.concat([Buffer.from([4]), ...jwkPoint(signing.publicKey)]);
  const boot = Object.fromEntries(PLATFORM_BOOT_PCRS.map((i) => [String(i), sha256(Buffer.from(`test PCR ${i}`)).toString('hex')]));

  const identity: PlatformIdentity = {
    // Padded, as read from TPM NV storage.
    ekCertificate: Buffer.concat([ekCertificate, Buffer.alloc(16, 0xff)]).toString('base64'),
    akPublic: sized(akArea).toString('base64'),
  };
  const reference: PlatformReference = {
    bootPcrs: boot,
    files: TEST_PLATFORM_FILES.filter((file) => !file.path.startsWith('/var/')).map(testReferenceEntry),
    dataPaths: ['/var/*'],
  };

  /** TPM2_ActivateCredential. */
  function activate(credential: string): Buffer {
    const blob = Buffer.from(credential, 'base64');
    if (blob.readUInt32BE(0) !== 0xbadcc0de || blob.readUInt32BE(4) !== 1) throw new Error('not a credential file');
    const objectLength = blob.readUInt16BE(8);
    const object = blob.subarray(10, 10 + objectLength);
    const wrapped = blob.subarray(12 + objectLength);
    const integrity = object.subarray(2, 2 + object.readUInt16BE(0));
    const encrypted = object.subarray(2 + integrity.length);
    const seed = privateDecrypt(
      { key: ek.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256', oaepLabel: Buffer.from('IDENTITY\0') },
      wrapped,
    );
    const kdfa = (label: string, context: Buffer, bits: number) =>
      hmac(seed, be(1, 4), Buffer.from(`${label}\0`), context, be(bits, 4)).subarray(0, bits / 8);
    if (!hmac(kdfa('INTEGRITY', Buffer.alloc(0), 256), encrypted, akName).equals(integrity)) {
      throw new Error('credential integrity check failed');
    }
    const decipher = createDecipheriv('aes-128-cfb', kdfa('STORAGE', akName, 128), Buffer.alloc(16));
    const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return plain.subarray(2, 2 + plain.readUInt16BE(0));
  }

  /** The evidence the machine answers a challenge with: a log of `files` and a signed quote. */
  function evidence(opts: TestQuoteOptions): PlatformEvidence {
    const ima = testImaLog(opts.files ?? TEST_PLATFORM_FILES);
    const recorded = opts.serviceKey ? Buffer.from(opts.serviceKey) : serviceKey;
    const recordedSigning = opts.signingKey ? Buffer.from(opts.signingKey) : signingKey;
    const keyPcr = sha256(Buffer.alloc(32), sha256(recorded, recordedSigning)).toString('hex');
    const pcrs: Record<string, string> = { ...boot, ...ima.pcrs, '15': keyPcr, ...opts.pcrs };
    const selection = opts.selection ?? PLATFORM_QUOTE_PCRS;
    const mask = Buffer.alloc(3);
    for (const i of selection) mask[i >> 3]! |= 1 << (i & 7);
    const quote = Buffer.concat([
      be(0xff544347, 4), be(0x8018, 2), sized(akName), sized(Buffer.from(opts.nonce, 'hex')), Buffer.alloc(17 + 8),
      be(1, 4), be(0x0b, 2), be(mask.length, 1), mask,
      sized(sha256(...selection.map((i) => Buffer.from(pcrs[String(i)] ?? '00'.repeat(32), 'hex')))),
    ]);
    return {
      intermediateCertificate: intermediate.toString('base64'),
      secret: opts.secret.toString('base64'),
      quote: quote.toString('base64'),
      signature: sign('sha256', quote, ak.privateKey).toString('base64'),
      pcrs,
      imaLog: ima.log,
      serviceKey: recorded.toString('hex'),
      signingKey: recordedSigning.toString('hex'),
    };
  }

  return {
    rootPem: toPem(root), identity, reference, serviceKey: serviceKey.toString('hex'),
    signingKey: signingKey.toString('hex'), signingPrivateKey: signing.privateKey, activate, evidence,
  };
}

/**
 * A test machine as the proof gate sees one: its claim, the reference that
 * accepts it (its own chip), and its answer to a challenge.
 */
export function createTestSealedSpark(options: TestPlatformOptions = {}) {
  const platform = createTestPlatform(options);
  const claim: WorkerProofClaim = { type: SEALED_SPARK_PROOF, identity: { ...platform.identity } };
  const reference: SealedSparkReference = { ...platform.reference, chips: [platformChipId(platform.identity.ekCertificate)] };
  /** Its evidence for `challenge`, holding `serviceKey` (a new boot's key) and a log of `files`. */
  const prove = (challenge: WorkerProofChallenge, opts: { serviceKey?: Uint8Array; signingKey?: Uint8Array; files?: TestLogFile[] } = {}): PlatformEvidence => platform.evidence({
    nonce: challenge['nonce']!,
    secret: platform.activate(challenge['credential']!),
    ...opts,
  });
  return { ...platform, claim, reference, prove };
}

export type TestSealedSpark = ReturnType<typeof createTestSealedSpark>;
