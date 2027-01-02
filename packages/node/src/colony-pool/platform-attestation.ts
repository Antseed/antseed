import {
  X509Certificate,
  constants,
  createCipheriv,
  createHash,
  createHmac,
  publicEncrypt,
  randomBytes,
  verify,
  type KeyObject,
} from 'node:crypto';
import { publicKeyObject } from './p256.js';

/**
 * Buyer-side check of a sealed DGX Spark worker's TPM evidence: the machine
 * booted and logged only what the buyer's reference allows, and PCR 15 held a
 * measurement of the sealed service's two public keys when quoted. The evidence does
 * not show who extended PCR 15, or when: that rests on the image the reference describes. Spec: docs/protocol/colony-pool.md, "Sealed DGX Spark workers".
 *
 * Two steps: makeCredential() turns the TPM's identity into a challenge the
 * buyer keeps, then verifyPlatformEvidence() checks the answer against it.
 */

/** Nuvoton "NPCTxxx ECC521 RootCA" (the TPM maker), SHA-256 08:3E:7B:D1:…:36:9D:40. */
export const NUVOTON_TPM_ROOT_CA = `-----BEGIN CERTIFICATE-----
MIICaTCCAcugAwIBAgIBAjAKBggqhkjOPQQDBDBWMR4wHAYDVQQDExVOUENUeHh4
IEVDQzUyMSBSb290Q0ExJzAlBgNVBAoTHk51dm90b24gVGVjaG5vbG9neSBDb3Jw
b3JhdGlvbjELMAkGA1UEBhMCVFcwIBcNMjMwNDI3MTYzNjU4WhgPMjA1MzA0Mjcx
NjM2NThaMFYxHjAcBgNVBAMTFU5QQ1R4eHggRUNDNTIxIFJvb3RDQTEnMCUGA1UE
ChMeTnV2b3RvbiBUZWNobm9sb2d5IENvcnBvcmF0aW9uMQswCQYDVQQGEwJUVzCB
mzAQBgcqhkjOPQIBBgUrgQQAIwOBhgAEASz6kM8At31gsD5vmtly3qL5fnciN3Qt
michas8CB8aW2tciXco/WkOYS71M4gxXaIYA5qy3w7ld25FsSdQzki5fAcgl+Cld
DPIQB8MovrHCD2W9HPWEccFT3cuJbtwXLyZhAa/pML5cRdkZk3SkOlm7YqLgoOTD
H6vUs/fqZjsloy+eo0UwQzAOBgNVHQ8BAf8EBAMCAgQwEgYDVR0TAQH/BAgwBgEB
/wIBAjAdBgNVHQ4EFgQUrZPISsSIxh9TsMrewF7un+M/CM0wCgYIKoZIzj0EAwQD
gYsAMIGHAkIBOEEErw+Y4yMWsXAadaSW6xd/mBVGsXqhMpzj4papN/7GqjXDfuK9
MgsZ7Px8flVvyCwklFaQ3BAmW4tfyl4N9L0CQUkCk38aTqb9ujPyxEr992ohb/fN
k4fcaU9h6ghtC0Rwjye33dZG+uuCoD+UJPXnbELFsVIno4CMU5wrbN/pjkTT
-----END CERTIFICATE-----`;

/** PCRs the quote must cover, in order. */
export const PLATFORM_QUOTE_PCRS: readonly number[] = [0, 2, 4, 7, 8, 9, 10, 12, 14, 15];
/** PCRs compared with the reference: firmware, boot loader, kernel, command line and machine-owner keys. */
export const PLATFORM_BOOT_PCRS: readonly number[] = [0, 2, 4, 7, 8, 9, 14];

/** Where the sealed service's own code is unpacked at boot. A data pattern never excuses a read here. */
export const SEALED_CODE_PATH = '/run/sealed-code/';
/** PCR 9 measures the initrd the sealed service starts from; all zeros means nothing was measured. */
const INITRD_PCR = 9;

/** What a good boot looks like. The buyer chooses it; it never comes from the pool or the worker. */
export interface PlatformReference {
  /** PCR number (decimal string) → lowercase hex, for every PCR in PLATFORM_BOOT_PCRS. */
  bootPcrs: Record<string, string>;
  /**
   * Allowed (path, digest, executed) log entries; the digest as the log writes it, e.g. `sha256:ab…`.
   * `executed` is true for an entry of PCR 12 and false for one of PCR 10, and one never allows the other.
   */
  files: ReadonlyArray<readonly [path: string, digest: string, executed: boolean]>;
  /** Path patterns (`*` matches any run of characters, `/` included; `?` one) whose reads are excused. Never executions, nor anything under SEALED_CODE_PATH. */
  dataPaths: readonly string[];
}

/** The TPM identity a worker presents before the challenge. */
export interface PlatformIdentity {
  /** Base64 DER endorsement key certificate (trailing NV padding allowed). */
  ekCertificate: string;
  /** Base64 TPM2B_PUBLIC of the attestation key. */
  akPublic: string;
}

/**
 * A buyer's challenge. Send the worker `nonce` and `credential` only, and keep
 * the whole object for verifyPlatformEvidence: it binds the answer to the
 * identity the credential was made for.
 */
export interface PlatformChallenge extends PlatformIdentity {
  /** 32 random bytes, hex: the quote's qualifying data. */
  nonce: string;
  /** Hex. Only the TPM holding both keys can recover it from `credential`. */
  secret: string;
  /** Base64 input to TPM2_ActivateCredential, in the tpm2-tools file format. */
  credential: string;
}

export interface PlatformEvidence {
  /**
   * Base64 DER of the TPM maker's CA that issued the endorsement certificate.
   * It differs between machines, so the worker supplies it; it must chain to the pinned root.
   */
  intermediateCertificate: string;
  /** Base64 of the secret TPM2_ActivateCredential returned. */
  secret: string;
  /** Base64 TPMS_ATTEST from TPM2_Quote over the SHA-256 bank. */
  quote: string;
  /** Base64 DER ECDSA-P256-SHA256 signature of `quote` by the attestation key. */
  signature: string;
  /** PCR number (decimal string) → lowercase hex, for every PCR in PLATFORM_QUOTE_PCRS. */
  pcrs: Record<string, string>;
  /** The kernel's `ascii_runtime_measurements_sha256` (ima-ng template). */
  imaLog: string;
  /** The service's P-256 encryption public key, 65-byte uncompressed point, hex. */
  serviceKey: string;
  /** Its P-256 public key that signs usage receipts, likewise. */
  signingKey: string;
}

export interface PlatformReport {
  /**
   * The service public key whose measurement PCR 15 held when quoted, lowercase
   * hex. Its key pair was generated and the measurement made at boot only if the reference's image guarantees that.
   */
  quotedServiceKey: string;
  /** The receipt-signing key measured with it, lowercase hex. */
  quotedSigningKey: string;
  pcrs: Record<string, string>;
  /** Log entries the quoted PCRs 10 and 12 cover. Later ones are unsigned and not counted. */
  verifiedLogEntries: number;
}

export type PlatformVerification =
  | { valid: true; report: PlatformReport }
  | { valid: false; reason: string };

export interface PlatformVerifyOptions {
  challenge: PlatformChallenge;
  reference: PlatformReference;
  /** Unix seconds. */
  now?: number;
  /** Trust anchor; Nuvoton's root unless a test overrides it. */
  rootCertificate?: string;
}

/** Largest IMA log read. A sealed boot logs a few thousand entries, about 1 to 2 MB. */
export const MAX_PLATFORM_LOG_BYTES = 8 * 1024 * 1024;
export const MAX_PLATFORM_LOG_ENTRIES = 50_000;
/** Longest accepted encoding of each other worker-supplied field, in characters. */
const MAX_FIELD_LENGTH = {
  ekCertificate: 16_384,
  akPublic: 1024,
  intermediateCertificate: 16_384,
  secret: 128,
  quote: 1024,
  signature: 256,
  serviceKey: 130,
  signingKey: 130,
} as const;

/** Refuses a worker-supplied field that is not a string of bounded length, before it is decoded. */
function bounded(name: keyof typeof MAX_FIELD_LENGTH, value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_FIELD_LENGTH[name]) throw new Error(`${name} is missing or too large`);
  return value;
}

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
const uint = (value: number, bytes: 2 | 4, littleEndian = false) => {
  const out = Buffer.alloc(bytes);
  if (littleEndian) out.writeUIntLE(value, 0, bytes);
  else out.writeUIntBE(value, 0, bytes);
  return out;
};
const tpm2b = (value: Uint8Array) => Buffer.concat([uint(value.length, 2), value]);

/** Cursor over TPM big-endian structures; reading past the end throws. */
class Reader {
  private offset = 0;
  constructor(private readonly bytes: Buffer) {}
  raw(length: number): Buffer {
    if (this.offset + length > this.bytes.length) throw new Error('truncated TPM structure');
    const out = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }
  num(length: number): number {
    return this.raw(length).readUIntBE(0, length);
  }
  sized(): Buffer {
    return this.raw(this.num(2));
  }
  end(): void {
    if (this.offset !== this.bytes.length) throw new Error('trailing bytes in TPM structure');
  }
}

const TPM_ALG_SHA256 = 0x0b;
const TPM_ALG_NULL = 0x10;
const TPM_ALG_ECDSA = 0x18;
const TPM_ALG_ECC = 0x23;
const TPM_ECC_NIST_P256 = 0x03;

/** TPMA_OBJECT: fixedTPM, fixedParent, sensitiveDataOrigin, restricted, sign. */
const AK_REQUIRED_ATTRIBUTES = (1 << 1) | (1 << 4) | (1 << 5) | (1 << 16) | (1 << 18);
const AK_DECRYPT_ATTRIBUTE = 1 << 17;

/**
 * Parses the attestation key and requires a restricted ECDSA P-256 signing key
 * fixed to its TPM, so it only signs what the TPM itself produced.
 */
function attestationKey(akPublic: string): { key: KeyObject; name: Buffer } {
  const outer = new Reader(Buffer.from(bounded('akPublic', akPublic), 'base64'));
  const area = outer.sized();
  outer.end();
  const r = new Reader(area);
  const type = r.num(2);
  const nameAlg = r.num(2);
  const attributes = r.num(4);
  r.sized(); // authPolicy
  const symmetric = r.num(2);
  const scheme = r.num(2);
  const schemeHash = r.num(2);
  const curve = r.num(2);
  const kdf = r.num(2);
  const x = r.sized();
  const y = r.sized();
  r.end();
  if (
    type !== TPM_ALG_ECC || nameAlg !== TPM_ALG_SHA256 || symmetric !== TPM_ALG_NULL || scheme !== TPM_ALG_ECDSA
    || schemeHash !== TPM_ALG_SHA256 || curve !== TPM_ECC_NIST_P256 || kdf !== TPM_ALG_NULL
    || (attributes & AK_REQUIRED_ATTRIBUTES) !== AK_REQUIRED_ATTRIBUTES || (attributes & AK_DECRYPT_ATTRIBUTE) !== 0
  ) {
    throw new Error('the attestation key is not a restricted signing key of the TPM');
  }
  return { key: publicKeyObject(Buffer.concat([Buffer.from([4]), x, y])), name: Buffer.concat([uint(TPM_ALG_SHA256, 2), sha256(area)]) };
}

/** The endorsement certificate without the padding TPM NV storage may add after it. */
function endorsementCertificate(base64: string): X509Certificate {
  const der = Buffer.from(bounded('ekCertificate', base64), 'base64');
  const length = der[0] === 0x30 && der[1] === 0x82 ? der.readUInt16BE(2) + 4 : der.length;
  return new X509Certificate(der.subarray(0, length));
}

/** Names one TPM: the SHA-256 of its endorsement certificate (DER), lowercase hex. */
export function platformChipId(ekCertificate: string): string {
  return sha256(endorsementCertificate(ekCertificate).raw).toString('hex');
}

/** TPM KDFa (SP 800-108 counter mode, HMAC-SHA-256), for outputs up to 256 bits. */
function kdfa(key: Uint8Array, label: string, context: Uint8Array, bits: number): Buffer {
  return hmac(key, uint(1, 4), Buffer.from(`${label}\0`), context, uint(bits, 4)).subarray(0, bits / 8);
}

/**
 * TPM2_MakeCredential for an RSA-2048 endorsement key: a secret only the TPM
 * with that key can recover, and only while it holds the named attestation key.
 * The endorsement certificate is checked later, by verifyPlatformEvidence.
 * Throws on an unusable identity.
 */
export function makeCredential(identity: PlatformIdentity): PlatformChallenge {
  const { name } = attestationKey(identity.akPublic);
  const ek = endorsementCertificate(identity.ekCertificate).publicKey;
  if (ek.asymmetricKeyType !== 'rsa' || ek.asymmetricKeyDetails?.modulusLength !== 2048) {
    throw new Error('the endorsement key is not RSA-2048');
  }
  const secret = randomBytes(32);
  const seed = randomBytes(32);
  const wrappedSeed = publicEncrypt(
    { key: ek, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256', oaepLabel: Buffer.from('IDENTITY\0') },
    seed,
  );
  const cipher = createCipheriv('aes-128-cfb', kdfa(seed, 'STORAGE', name, 128), Buffer.alloc(16));
  const encrypted = Buffer.concat([cipher.update(tpm2b(secret)), cipher.final()]);
  const integrity = hmac(kdfa(seed, 'INTEGRITY', Buffer.alloc(0), 256), encrypted, name);
  const credential = Buffer.concat([
    uint(0xbadcc0de, 4), uint(1, 4),
    tpm2b(Buffer.concat([tpm2b(integrity), encrypted])),
    tpm2b(wrappedSeed),
  ]);
  return {
    ekCertificate: identity.ekCertificate,
    akPublic: identity.akPublic,
    nonce: randomBytes(32).toString('hex'),
    secret: secret.toString('hex'),
    credential: credential.toString('base64'),
  };
}

function checkCertificates(ekCertificate: string, intermediateCertificate: string, rootPem: string, now: number): void {
  const ek = endorsementCertificate(ekCertificate);
  const intermediate = new X509Certificate(Buffer.from(bounded('intermediateCertificate', intermediateCertificate), 'base64'));
  const root = new X509Certificate(rootPem);
  for (const cert of [ek, intermediate, root]) {
    if (!(Date.parse(cert.validFrom) / 1000 <= now + 60 && now <= Date.parse(cert.validTo) / 1000)) {
      throw new Error('a TPM certificate is not valid now');
    }
  }
  const issued = (cert: X509Certificate, issuer: X509Certificate) =>
    issuer.ca && cert.checkIssued(issuer) && cert.verify(issuer.publicKey);
  if (ek.ca || !issued(ek, intermediate) || !issued(intermediate, root)) {
    throw new Error('the TPM certificate is not from the chip maker');
  }
}

/** Checks the quote's signature, nonce and PCR selection, and that `pcrs` are the values it covers. */
function checkQuote(akKey: KeyObject, evidence: PlatformEvidence, nonce: Buffer): Record<string, string> {
  const quote = Buffer.from(bounded('quote', evidence.quote), 'base64');
  const signature = Buffer.from(bounded('signature', evidence.signature), 'base64');
  if (!verify('sha256', quote, akKey, signature)) throw new Error('bad TPM signature');
  const r = new Reader(quote);
  if (r.num(4) !== 0xff544347 || r.num(2) !== 0x8018) throw new Error('not a TPM quote');
  r.sized(); // qualifiedSigner
  if (!r.sized().equals(nonce)) throw new Error('the quote answers another nonce');
  r.raw(17 + 8); // clockInfo, firmwareVersion
  if (r.num(4) !== 1 || r.num(2) !== TPM_ALG_SHA256) throw new Error('unexpected PCR bank');
  const select = r.raw(r.num(1));
  const selected = [...select].flatMap((byte, i) => [0, 1, 2, 3, 4, 5, 6, 7].filter((bit) => byte & (1 << bit)).map((bit) => i * 8 + bit));
  if (selected.join() !== PLATFORM_QUOTE_PCRS.join()) throw new Error('unexpected PCR selection');
  const digest = r.sized();
  r.end();

  const pcrs: Record<string, string> = {};
  const values: Buffer[] = [];
  for (const index of PLATFORM_QUOTE_PCRS) {
    const value = evidence.pcrs[String(index)];
    if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new Error(`PCR ${index} is missing or malformed`);
    pcrs[String(index)] = value;
    values.push(Buffer.from(value, 'hex'));
  }
  if (!digest.equals(sha256(...values))) {
    throw new Error('the PCR values do not match the signed quote');
  }
  return pcrs;
}

/** Matching steps one log may cost. An ordinary log and reference need a few million. */
const MAX_PATTERN_STEPS = 50_000_000;

/**
 * Returns a matcher for `*` and `?` patterns. The paths are the worker's, so it
 * backtracks to the last `*` only (at most path × pattern steps) and refuses the
 * log once all its calls together pass MAX_PATTERN_STEPS.
 */
function patternMatcher(): (pattern: string, path: string) => boolean {
  let steps = 0;
  return (pattern, path) => {
    let p = 0;
    let s = 0;
    let star = -1;
    let resume = 0;
    while (s < path.length) {
      if (++steps > MAX_PATTERN_STEPS) throw new Error('matching the program log against the data patterns takes too long');
      if (pattern[p] === '*') {
        star = p++;
        resume = s;
      } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === path[s])) {
        p++;
        s++;
      } else if (star >= 0) {
        p = star + 1;
        s = ++resume;
      } else {
        return false;
      }
    }
    while (pattern[p] === '*') p++;
    return p === pattern.length;
  };
}

const LOG_LINE = /^ *(\d{1,2}) ([0-9a-f]{64}) ima-ng ([a-z0-9-]+):([0-9a-f]*) (.+)$/;
const EXECUTED_PCR = 12;
const READ_PCR = 10;

/** One (path, digest, executed) log entry, as the key a logged entry is looked up by. */
const referenceFileKey = (path: string, digest: string, executed: boolean) => `${executed} ${digest} ${path}`;

/**
 * The reference's file entries as lookup keys. A two-element entry, the earlier
 * format, does not say whether the file was executed, so it is refused.
 */
function referenceFileKeys(files: PlatformReference['files']): Set<string> {
  return new Set(files.map(([path, digest, executed]) => {
    if (typeof executed !== 'boolean') {
      throw new Error(`the reference entry for ${path} has no executed flag: record the reference again as [path, digest, executed] (docs/protocol/colony-pool.md, "Recording a reference again")`);
    }
    return referenceFileKey(path, digest, executed);
  }));
}

/**
 * Replays the IMA log into PCRs 10 (read) and 12 (executed), recomputing each
 * entry from its file digest and path, and checks every entry against the
 * reference. The log may run past the quote, as the kernel keeps measuring.
 * Nothing signs those later entries, so they can only cause a refusal. Returns
 * the number of entries the quoted PCRs cover.
 */
function checkLog(log: string, pcrs: Record<string, string>, reference: PlatformReference): number {
  // A sealed boot executes something, so an empty PCR 12 means executions were not recorded there.
  if (pcrs[String(EXECUTED_PCR)] === '0'.repeat(64)) throw new Error('no executed program was recorded in PCR 12');
  if (typeof log !== 'string' || Buffer.byteLength(log) > MAX_PLATFORM_LOG_BYTES) throw new Error('the program log is missing or too large');
  const lines = log.split('\n', MAX_PLATFORM_LOG_ENTRIES + 2);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length > MAX_PLATFORM_LOG_ENTRIES) throw new Error('the program log has too many entries');
  const allowed = referenceFileKeys(reference.files);
  const matches = patternMatcher();
  const running = new Map<number, Buffer>([[READ_PCR, Buffer.alloc(32)], [EXECUTED_PCR, Buffer.alloc(32)]]);
  const seen = new Map<number, number>();
  // PCR → how many of its entries the quoted value covers.
  const covered = new Map<number, number>();
  let unknownCount = 0;
  const unknownSample: string[] = [];

  for (const line of lines) {
    const match = LOG_LINE.exec(line);
    if (!match) throw new Error('malformed log entry');
    const [, pcr, template, algorithm, fileDigest, path] = match as unknown as [string, string, string, string, string, string];
    const index = Number(pcr);
    const previous = running.get(index);
    if (!previous) throw new Error('unexpected log register');
    // A violation (the file changed while it was measured) extends the PCR with ones, so the TPM
    // covers neither its path nor its digest: the worker could name any file. None is acceptable.
    if (/^0+$/.test(template)) throw new Error(`measurement violation: ${path}`);
    const field = Buffer.concat([Buffer.from(`${algorithm}:\0`), Buffer.from(fileDigest, 'hex')]);
    const name = Buffer.from(`${path}\0`);
    const computed = sha256(uint(field.length, 4, true), field, uint(name.length, 4, true), name);
    if (computed.toString('hex') !== template) throw new Error(`log entry edited: ${path}`);
    const next = sha256(previous, computed);
    running.set(index, next);
    const count = (seen.get(index) ?? 0) + 1;
    seen.set(index, count);
    if (next.toString('hex') === pcrs[pcr]) covered.set(index, count);

    if (allowed.has(referenceFileKey(path, `${algorithm}:${fileDigest}`, index === EXECUTED_PCR))) continue;
    if (index === READ_PCR && !path.startsWith(SEALED_CODE_PATH) && reference.dataPaths.some((pattern) => matches(pattern, path))) continue;
    unknownCount += 1;
    if (unknownSample.length < 6) unknownSample.push(path);
  }

  const read = covered.get(READ_PCR);
  const executed = covered.get(EXECUTED_PCR);
  if (read === undefined || executed === undefined) throw new Error('the program log does not match the TPM');
  if (unknownCount > 0) throw new Error(`${unknownCount} unexpected programs or files, e.g. ${unknownSample.join(', ')}`);
  return read + executed;
}

/**
 * Verifies a worker's answer to the buyer's challenge. Valid means: the
 * attestation key is inside a TPM the chip maker certified, that TPM quoted
 * this nonce, the boot matches the reference, everything executed or read is
 * allowed by it, and PCR 15 held exactly the measurement of the service's two public
 * keys when quoted. It does not show when, or by what, PCR 15 was extended.
 */
export function verifyPlatformEvidence(evidence: PlatformEvidence, options: PlatformVerifyOptions): PlatformVerification {
  const { challenge, reference } = options;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  try {
    checkCertificates(challenge.ekCertificate, evidence.intermediateCertificate, options.rootCertificate ?? NUVOTON_TPM_ROOT_CA, now);
    const ak = attestationKey(challenge.akPublic);
    if (!Buffer.from(bounded('secret', evidence.secret), 'base64').equals(Buffer.from(challenge.secret, 'hex'))) {
      throw new Error('the attestation key is not inside the certified TPM');
    }
    const pcrs = checkQuote(ak.key, evidence, Buffer.from(challenge.nonce, 'hex'));
    for (const index of PLATFORM_BOOT_PCRS) {
      const expected = reference.bootPcrs[String(index)];
      if (!expected) throw new Error(`the reference has no value for PCR ${index}`);
      if (index === INITRD_PCR && /^0+$/.test(expected)) throw new Error('the reference measured no initrd (PCR 9)');
      if (pcrs[String(index)] !== expected) throw new Error(`firmware, kernel or boot settings differ (PCR ${index})`);
    }
    const verifiedLogEntries = checkLog(evidence.imaLog, pcrs, reference);
    const serviceKey = Buffer.from(bounded('serviceKey', evidence.serviceKey), 'hex');
    publicKeyObject(serviceKey); // a point on P-256
    const signingKey = Buffer.from(bounded('signingKey', evidence.signingKey), 'hex');
    publicKeyObject(signingKey);
    if (pcrs['15'] !== sha256(Buffer.alloc(32), sha256(serviceKey, signingKey)).toString('hex')) {
      throw new Error('PCR 15 does not record exactly these service and signing keys');
    }
    return { valid: true, report: { quotedServiceKey: serviceKey.toString('hex'), quotedSigningKey: signingKey.toString('hex'), pcrs, verifiedLogEntries } };
  } catch (error) {
    return { valid: false, reason: error instanceof Error ? error.message : 'malformed platform evidence' };
  }
}
