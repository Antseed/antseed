/**
 * Real ECDSA P-256 X.509 chains minted with the `openssl` CLI, with signed CT
 * SCTs embedded in the leaves, and the measured TLS trust bundle (SPEC section 4.1).
 */
import { execFileSync } from 'node:child_process';
import { X509Certificate, generateKeyPairSync, randomBytes, sign as nodeSign, verify as nodeVerify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CtLogKeyConfig, Hex32, SignedSctV1, UpstreamTlsTrustBundle } from '../types.js';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  canonicalJcs,
  concatBytes,
  parseJsonBytesStrict,
  sha256Hex,
  sha256JcsHex,
  u64be,
  utf8Bytes,
} from '../crypto/canonical.js';

export const ANTHROPIC_HOST = 'api.anthropic.com';
export const OPENAI_HOST = 'api.openai.com';
export const ANTHROPIC_UPSTREAM_ID = 'anthropic';
export const OPENAI_UPSTREAM_ID = 'openai';
/** Reached with short-lived bearer tokens of a cloud IAM client; keeps nothing. */
export const CLOUD_IAM_HOST = 'iam.anthropic.example';
export const CLOUD_IAM_UPSTREAM_ID = 'cloud-iam-claude';
/** Reached with delegated tokens of an end-user account, on the public API host. */
export const CONSUMER_OAUTH_UPSTREAM_ID = 'claude-oauth';
export const OAUTH_TOKEN_HOST = 'oauth.antseed-mock.local';
export const CLOUD_IAM_TOKEN_PATH = '/token';
export const CONSUMER_OAUTH_TOKEN_PATH = '/v1/oauth/token';
/** RFC 6962 section 3.3: the certificate extension that carries the SCT list. */
export const SCT_CERT_OID = '1.3.6.1.4.1.11129.2.4.2';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// ---------------------------------------------------------------------------
// Certificate minting
// ---------------------------------------------------------------------------

export interface CertificateCredential {
  certPem: string;
  certDer: Buffer;
  privateKeyPem: string;
  notBeforeMs: number;
  notAfterMs: number;
}

/** `leaf` is a TLS server certificate; `signer` is a non-TLS end entity (the PCK). */
export type CertProfile = 'root' | 'intermediate' | 'leaf' | 'signer';

export interface MintCertificateInput {
  commonName: string;
  profile: CertProfile;
  /** Omit only for `root` (self-signed). */
  issuer?: CertificateCredential;
  dnsName?: string;
  notBeforeMs: number;
  notAfterMs: number;
  /** Default: a new key and a random serial number. Set both to mint the final certificate of a precertificate. */
  privateKeyPem?: string;
  serialHex?: string;
  /** Leaf only. DER value of the `SCT_CERT_OID` extension. */
  sctExtensionValue?: Uint8Array;
}

const OPENSSL_CONFIG = `
[req]
distinguished_name = dn
prompt = no
[dn]
CN = replaced-by-subj
[root]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[intermediate]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
[signer]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
[leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
subjectAltName = $ENV::ANTSEED_SAN
`; // [leaf] stays last: mintCertificate appends the SCT extension to it

function generateP256KeyPair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

/** 16 bytes; the first is in 0x01..0x7f, so that the DER integer is positive and has no leading zero. */
function randomSerialHex(): string {
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) || 1;
  return bytesToHex(serial);
}

/** `YYYYMMDDHHMMSSZ` */
function asn1Time(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace(/[-:T]/g, '')}Z`;
}

/**
 * Mints one certificate with `openssl req -x509`. `-not_before`/`-not_after`
 * (OpenSSL 3.4+) set exact validity, so an already-expired leaf needs no CA
 * database and no clock faking. Keys only touch a 0700 temp dir that is always
 * removed.
 */
export function mintCertificate(input: MintCertificateInput): CertificateCredential {
  if ((input.profile === 'root') !== (input.issuer === undefined)) {
    throw new TypeError('mintCertificate: exactly the root profile must be self-signed');
  }
  if ((input.profile === 'leaf') !== (input.dnsName !== undefined)) {
    throw new TypeError('mintCertificate: exactly the leaf profile must have a dnsName');
  }
  if (input.sctExtensionValue && input.profile !== 'leaf') throw new TypeError('mintCertificate: only a leaf can embed SCTs');
  const { privateKeyPem = generateP256KeyPair().privateKeyPem, serialHex = randomSerialHex(), sctExtensionValue } = input;
  const config = sctExtensionValue ? `${OPENSSL_CONFIG}${SCT_CERT_OID} = DER:${bytesToHex(sctExtensionValue)}\n` : OPENSSL_CONFIG;
  const dir = mkdtempSync(join(tmpdir(), 'antseed-poc-ca-'));
  try {
    const file = (name: string, content: string): string => {
      const path = join(dir, name);
      writeFileSync(path, content, { mode: 0o600 });
      return path;
    };
    const args = [
      'req', '-new', '-x509', '-sha256',
      '-config', file('openssl.cnf', config),
      '-extensions', input.profile,
      '-key', file('subject.key', privateKeyPem),
      '-subj', `/CN=${input.commonName}`,
      '-set_serial', `0x${serialHex}`,
      '-not_before', asn1Time(input.notBeforeMs),
      '-not_after', asn1Time(input.notAfterMs),
    ];
    if (input.issuer) {
      args.push(
        '-CA', file('issuer.pem', input.issuer.certPem),
        '-CAkey', file('issuer.key', input.issuer.privateKeyPem),
      );
    }
    let certPem: string;
    try {
      certPem = execFileSync('openssl', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ANTSEED_SAN: `DNS:${input.dnsName ?? 'unused.invalid'}` },
      });
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? String(error);
      throw new Error(`openssl failed to mint "${input.commonName}" (OpenSSL >= 3.4 required): ${stderr}`);
    }
    const cert = new X509Certificate(certPem);
    return {
      certPem,
      certDer: Buffer.from(cert.raw),
      privateKeyPem,
      notBeforeMs: Date.parse(cert.validFrom),
      notAfterMs: Date.parse(cert.validTo),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function getCertSpkiSha256(certPemOrDer: string | Uint8Array): Hex32 {
  const cert = new X509Certificate(certPemOrDer);
  return sha256Hex(cert.publicKey.export({ type: 'spki', format: 'der' }));
}

export function getCertSha256(certPemOrDer: string | Uint8Array): Hex32 {
  return sha256Hex(new X509Certificate(certPemOrDer).raw);
}

// ---------------------------------------------------------------------------
// CT logs & SCTs
// ---------------------------------------------------------------------------

export interface CtLogSigner extends CtLogKeyConfig {
  privateKeyPem: string;
}

function createCtLog(logId: string): CtLogSigner {
  return { logId, ...generateP256KeyPair() };
}

/**
 * `utf8("antseed-sct-v1") || tbsWithoutSctDer || u64be(sctTimestampMs)`, hashed by
 * ECDSA-SHA256. As in RFC 6962, a log signs the certificate as it was before the
 * SCTs were added to it.
 */
function sctPreimage(tbsWithoutSctDer: Uint8Array, timestampMs: number): Buffer {
  return concatBytes(utf8Bytes('antseed-sct-v1'), tbsWithoutSctDer, u64be(timestampMs));
}

/** The content of the SCT extension: canonical `{ version, scts }` as UTF-8. */
export function signSctBundle(
  tbsWithoutSctDer: Uint8Array,
  timestampMs: number,
  logs: readonly CtLogSigner[],
): Buffer {
  const scts: SignedSctV1[] = logs.map((log) => ({
    logId: log.logId,
    timestampMs,
    signatureB64: bytesToBase64(nodeSign('sha256', sctPreimage(tbsWithoutSctDer, timestampMs), log.privateKeyPem)),
  }));
  return utf8Bytes(canonicalJcs({ version: 1, scts }));
}

export interface VerifySctBundleInput {
  sctBundle: Uint8Array;
  tbsWithoutSctDer: Uint8Array;
  ctLogs: readonly CtLogKeyConfig[];
  allowedCtLogIds: readonly string[];
  /** SCTs issued after this instant (plus 60s skew) are ignored. */
  nowMs: number;
}

const SCT_CLOCK_SKEW_MS = 60_000;
const MAX_SCTS = 16;

/**
 * Returns the sorted, distinct ids of allowed logs with a valid signature over
 * `tbsWithoutSctDer`. Invalid or unknown SCTs do not count; a malformed bundle
 * counts as empty. Callers compare the length against `minSctCount`.
 */
export function verifySctBundle(input: VerifySctBundleInput): string[] {
  let scts: unknown;
  try {
    const bundle = parseJsonBytesStrict<{ version?: unknown; scts?: unknown } | null>(input.sctBundle);
    if (bundle?.version !== 1) return [];
    scts = bundle.scts;
  } catch {
    return [];
  }
  if (!Array.isArray(scts) || scts.length > MAX_SCTS) return [];

  const valid = new Set<string>();
  for (const sct of scts as Array<Partial<SignedSctV1> | null>) {
    const log = input.ctLogs.find((l) => l.logId === sct?.logId);
    if (!sct || !log || !input.allowedCtLogIds.includes(log.logId)) continue;
    const { timestampMs, signatureB64 } = sct;
    if (typeof timestampMs !== 'number' || typeof signatureB64 !== 'string') continue;
    if (!Number.isSafeInteger(timestampMs) || timestampMs < 0) continue;
    if (timestampMs > input.nowMs + SCT_CLOCK_SKEW_MS) continue;
    try {
      const signature = base64ToBytes(signatureB64);
      if (nodeVerify('sha256', sctPreimage(input.tbsWithoutSctDer, timestampMs), log.publicKeyPem, signature)) {
        valid.add(log.logId);
      }
    } catch {
      // Malformed signature encoding: does not count.
    }
  }
  return [...valid].sort();
}

// ---------------------------------------------------------------------------
// SCTs embedded in a certificate
// ---------------------------------------------------------------------------

const DER = { BOOLEAN: 0x01, OCTET_STRING: 0x04, OID: 0x06, SEQUENCE: 0x30, EXTENSIONS: 0xa3 } as const;
const MAX_DER_LENGTH_BYTES = 3;

/** Offsets into the certificate: the element is `[start, end)`, its content `[contentStart, end)`. */
interface DerElement {
  tag: number;
  start: number;
  contentStart: number;
  end: number;
}

/** Strict DER: definite, minimal lengths that stay inside `limit`. */
function readDer(der: Uint8Array, start: number, limit: number): DerElement {
  const malformed = (): never => { throw new TypeError('malformed DER'); };
  if (start + 2 > limit) return malformed();
  const tag = der[start]!;
  if ((tag & 0x1f) === 0x1f) return malformed(); // multi-byte tags do not occur in certificates
  let contentStart = start + 2;
  let length = der[start + 1]!;
  if (length >= 0x80) {
    const lengthBytes = length & 0x7f;
    contentStart += lengthBytes;
    if (lengthBytes === 0 || lengthBytes > MAX_DER_LENGTH_BYTES || contentStart > limit) return malformed();
    length = 0;
    for (let i = start + 2; i < contentStart; i++) length = length * 256 + der[i]!;
    if (length < 0x80 || der[start + 2] === 0) return malformed();
  }
  const end = contentStart + length;
  return end > limit ? malformed() : { tag, start, contentStart, end };
}

/** The elements that exactly fill the content of `parent`. */
function derChildren(der: Uint8Array, parent: DerElement): DerElement[] {
  const children: DerElement[] = [];
  for (let at = parent.contentStart; at < parent.end; at = children.at(-1)!.end) children.push(readDer(der, at, parent.end));
  return children;
}

function encodeDer(tag: number, content: Uint8Array): Buffer {
  if (content.length < 0x80) return concatBytes(Buffer.of(tag, content.length), content);
  const length: number[] = [];
  for (let rest = content.length; rest > 0; rest = Math.floor(rest / 256)) length.unshift(rest % 256);
  if (length.length > MAX_DER_LENGTH_BYTES) throw new RangeError('DER element too long');
  return concatBytes(Buffer.of(tag, 0x80 | length.length, ...length), content);
}

/** Content bytes of the OID `SCT_CERT_OID`. */
const SCT_OID_DER = Buffer.from('2b06010401d679020402', 'hex');

export interface CertSctBundle {
  /** Absent when the certificate has no SCT extension. */
  sctBundle?: Buffer;
  /** The `tbsCertificate` without that extension: what the CT logs signed. */
  tbsWithoutSctDer: Buffer;
}

/**
 * Splits the SCT extension off a certificate. Throws `TypeError` for anything
 * but one strictly encoded certificate, and for a repeated extension.
 */
export function extractCertSctBundle(leafCertDer: Uint8Array): CertSctBundle {
  const der = Buffer.from(leafCertDer.buffer, leafCertDer.byteOffset, leafCertDer.byteLength);
  const check = (ok: boolean): void => {
    if (!ok) throw new TypeError('unexpected certificate structure');
  };
  const bytesOf = (e: DerElement): Buffer => der.subarray(e.start, e.end);

  const certificate = readDer(der, 0, der.length);
  check(certificate.tag === DER.SEQUENCE && certificate.end === der.length);
  const certificateFields = derChildren(der, certificate);
  const tbs = certificateFields[0]!;
  check(certificateFields.length === 3 && tbs.tag === DER.SEQUENCE);

  const tbsFields = derChildren(der, tbs);
  const wrapper = tbsFields.at(-1);
  if (!tbsFields.some((field) => field.tag === DER.EXTENSIONS)) return { tbsWithoutSctDer: Buffer.from(bytesOf(tbs)) };
  check(wrapper!.tag === DER.EXTENSIONS && tbsFields.filter((field) => field.tag === DER.EXTENSIONS).length === 1);
  const [extensionList, ...extra] = derChildren(der, wrapper!);
  check(extensionList?.tag === DER.SEQUENCE && extra.length === 0);

  const seenOids = new Set<string>();
  const others: Buffer[] = [];
  let sctBundle: Buffer | undefined;
  for (const extension of derChildren(der, extensionList!)) {
    const fields = derChildren(der, extension);
    const [oid, value] = [fields[0], fields.at(-1)];
    check(extension.tag === DER.SEQUENCE && oid?.tag === DER.OID && value?.tag === DER.OCTET_STRING
      && (fields.length === 2 || (fields.length === 3 && fields[1]!.tag === DER.BOOLEAN)));
    const oidDer = der.subarray(oid!.contentStart, oid!.end);
    if (seenOids.has(bytesToHex(oidDer))) throw new TypeError('duplicate certificate extension');
    seenOids.add(bytesToHex(oidDer));
    if (!oidDer.equals(SCT_OID_DER)) {
      others.push(bytesOf(extension));
      continue;
    }
    // RFC 6962: the extension value is itself an OCTET STRING.
    const [inner, ...trailing] = derChildren(der, value!);
    check(inner?.tag === DER.OCTET_STRING && trailing.length === 0);
    sctBundle = Buffer.from(der.subarray(inner!.contentStart, inner!.end));
  }
  if (!sctBundle) return { tbsWithoutSctDer: Buffer.from(bytesOf(tbs)) };

  // Removing it changes three lengths: of the list, of its [3] wrapper and of the whole TBS.
  const fields = tbsFields.slice(0, -1).map(bytesOf);
  if (others.length > 0) fields.push(encodeDer(DER.EXTENSIONS, encodeDer(DER.SEQUENCE, concatBytes(...others))));
  return { sctBundle, tbsWithoutSctDer: encodeDer(DER.SEQUENCE, concatBytes(...fields)) };
}

export type VerifyCertSctsInput = Omit<VerifySctBundleInput, 'sctBundle' | 'tbsWithoutSctDer'> & { leafCertDer: Uint8Array };

/** `verifySctBundle` for the SCTs inside a certificate. None, or a malformed certificate, counts as empty. */
export function verifyCertScts({ leafCertDer, ...rules }: VerifyCertSctsInput): string[] {
  let extracted: CertSctBundle;
  try {
    extracted = extractCertSctBundle(leafCertDer);
  } catch {
    return [];
  }
  const { sctBundle, tbsWithoutSctDer } = extracted;
  return sctBundle ? verifySctBundle({ ...rules, sctBundle, tbsWithoutSctDer }) : [];
}

// ---------------------------------------------------------------------------
// Fixture set
// ---------------------------------------------------------------------------

/** What a TLS server needs to present a leaf. */
export interface ServerIdentity {
  host: string;
  leaf: CertificateCredential;
  /** Leaf followed by its intermediate. */
  chainPem: string;
}

export interface CaFixtures {
  trusted: {
    rootCertPem: string;
    intermediateCertPem: string;
    anthropic: ServerIdentity;
    openai: ServerIdentity;
    /** Same trusted intermediate as `anthropic`, valid `[now-48h, now-24h]`. */
    expiredAnthropic: ServerIdentity;
    cloudIam: ServerIdentity;
    oauthToken: ServerIdentity;
  };
  rogue: {
    rootCertPem: string;
    intermediateCertPem: string;
    anthropic: ServerIdentity;
    oauthToken: ServerIdentity;
  };
  /**
   * Issued by the trusted intermediate for the right host, so that every check
   * but the one on SCTs passes.
   */
  badSct: Record<BadSctIdentityName, ServerIdentity>;
  ctLogs: CtLogSigner[];
}

export type BadSctIdentityName =
  | 'noSctAnthropic' | 'singleSctAnthropic' | 'forgedSctAnthropic'
  | 'noSctOAuth' | 'forgedSctOAuth' | 'wrongCertSctOAuth';

function mintChain(label: string, now: number) {
  // CAs predate the expired leaf so the whole chain is valid under a rolled-back clock.
  const validity = { notBeforeMs: now - 30 * DAY_MS, notAfterMs: now + 365 * DAY_MS };
  const root = mintCertificate({ commonName: `${label}RootCA`, profile: 'root', ...validity });
  const intermediate = mintCertificate({
    commonName: `${label}IntermediateCA`, profile: 'intermediate', issuer: root, ...validity,
  });
  return { root, intermediate };
}

/** What the CA embeds for a precertificate; `undefined` leaves the extension out. */
type SctSource = (tbsWithoutSctDer: Buffer, timestampMs: number) => Uint8Array | undefined;
const signedBy = (logs: readonly CtLogSigner[]): SctSource => (tbs, timestampMs) => signSctBundle(tbs, timestampMs, logs);

/** As in RFC 6962: mint a precertificate, let the logs sign it, mint the same certificate with the SCTs in it. */
function mintServerIdentity(
  host: string,
  intermediate: CertificateCredential,
  sctSource: SctSource,
  notBeforeMs: number,
  notAfterMs: number,
): ServerIdentity {
  const input: MintCertificateInput = {
    commonName: host, profile: 'leaf', issuer: intermediate, dnsName: host, notBeforeMs, notAfterMs, serialHex: randomSerialHex(),
  };
  const precertificate = mintCertificate(input);
  const { tbsWithoutSctDer: precertificateTbs } = extractCertSctBundle(precertificate.certDer);
  const sctBundle = sctSource(precertificateTbs, precertificate.notBeforeMs);
  let leaf = precertificate;
  if (sctBundle) {
    const { privateKeyPem } = precertificate;
    leaf = mintCertificate({ ...input, privateKeyPem, sctExtensionValue: encodeDer(DER.OCTET_STRING, sctBundle) });
    const embedded = extractCertSctBundle(leaf.certDer);
    if (!embedded.sctBundle?.equals(sctBundle) || !embedded.tbsWithoutSctDer.equals(precertificateTbs)) {
      throw new Error(`the certificate for "${host}" differs from its precertificate in more than the SCTs`);
    }
  }
  return { host, leaf, chainPem: `${leaf.certPem.trimEnd()}\n${intermediate.certPem}` };
}

export function createCaFixtures(now: number = Date.now()): CaFixtures {
  const ctLogs = [createCtLog('ct-log-alpha'), createCtLog('ct-log-beta')];
  const trusted = mintChain('Pinned', now);
  const rogue = mintChain('Rogue', now);
  // The attacker reuses the real log ids but cannot sign with the real log keys.
  const forgedCtLogs = ctLogs.map((log) => createCtLog(log.logId));
  const current = [now - HOUR_MS, now + DAY_MS] as const;
  const expired = [now - 2 * DAY_MS, now - DAY_MS] as const;
  const genuine = signedBy(ctLogs);
  const forged = signedBy(forgedCtLogs);
  const mintTrusted = (host: string, scts: SctSource, validity: readonly [number, number] = current): ServerIdentity =>
    mintServerIdentity(host, trusted.intermediate, scts, ...validity);
  const oauthToken = mintTrusted(OAUTH_TOKEN_HOST, genuine);
  return {
    trusted: {
      rootCertPem: trusted.root.certPem,
      intermediateCertPem: trusted.intermediate.certPem,
      anthropic: mintTrusted(ANTHROPIC_HOST, genuine),
      openai: mintTrusted(OPENAI_HOST, genuine),
      expiredAnthropic: mintTrusted(ANTHROPIC_HOST, genuine, expired),
      cloudIam: mintTrusted(CLOUD_IAM_HOST, genuine),
      oauthToken,
    },
    rogue: {
      rootCertPem: rogue.root.certPem,
      intermediateCertPem: rogue.intermediate.certPem,
      anthropic: mintServerIdentity(ANTHROPIC_HOST, rogue.intermediate, forged, ...current),
      oauthToken: mintServerIdentity(OAUTH_TOKEN_HOST, rogue.intermediate, forged, ...current),
    },
    badSct: {
      noSctAnthropic: mintTrusted(ANTHROPIC_HOST, () => undefined),
      singleSctAnthropic: mintTrusted(ANTHROPIC_HOST, signedBy(ctLogs.slice(0, 1))),
      forgedSctAnthropic: mintTrusted(ANTHROPIC_HOST, forged),
      noSctOAuth: mintTrusted(OAUTH_TOKEN_HOST, () => undefined),
      forgedSctOAuth: mintTrusted(OAUTH_TOKEN_HOST, forged),
      // Genuine SCTs, but of another certificate for the same host.
      wrongCertSctOAuth: mintTrusted(OAUTH_TOKEN_HOST, () => extractCertSctBundle(oauthToken.leaf.certDer).sctBundle),
    },
    ctLogs,
  };
}

// ---------------------------------------------------------------------------
// Trust bundle
// ---------------------------------------------------------------------------

export function buildTlsTrustBundle(fixtures: CaFixtures): UpstreamTlsTrustBundle {
  const pinned = {
    rootCertPem: fixtures.trusted.rootCertPem,
    issuerSpkiPins: [getCertSpkiSha256(fixtures.trusted.intermediateCertPem)],
    minSctCount: 2,
    allowedCtLogIds: fixtures.ctLogs.map((log) => log.logId),
  };
  const shared = { ...pinned, upstreamPrivacyClass: 'standard_api' as const };
  return {
    version: 1,
    upstreams: [
      {
        ...shared,
        upstreamId: ANTHROPIC_UPSTREAM_ID,
        host: ANTHROPIC_HOST,
        apiFormat: 'anthropic',
        allowedPaths: ['/v1/messages'],
      },
      {
        ...shared,
        upstreamId: OPENAI_UPSTREAM_ID,
        host: OPENAI_HOST,
        apiFormat: 'openai',
        allowedPaths: ['/v1/chat/completions', '/v1/responses'],
      },
      {
        ...shared,
        upstreamId: CLOUD_IAM_UPSTREAM_ID,
        host: CLOUD_IAM_HOST,
        apiFormat: 'anthropic',
        allowedPaths: ['/v1/messages'],
        allowedAuthSchemes: ['oauth2_bearer'],
        credentialClass: 'cloud_iam_oauth',
        enforcesStatelessStoreFalse: true,
        oauthTokenEndpoint: { ...pinned, host: OAUTH_TOKEN_HOST, path: CLOUD_IAM_TOKEN_PATH, requestEncoding: 'form' },
      },
      {
        ...shared,
        upstreamId: CONSUMER_OAUTH_UPSTREAM_ID,
        host: ANTHROPIC_HOST,
        apiFormat: 'anthropic',
        allowedPaths: ['/v1/messages'],
        allowedAuthSchemes: ['oauth2_bearer'],
        credentialClass: 'consumer_oauth',
        enforcesStatelessStoreFalse: false,
        fixedHeaders: {
          'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20', 'user-agent': 'claude-cli/2.1.75', 'x-app': 'cli',
        },
        oauthTokenEndpoint: {
          ...pinned,
          host: OAUTH_TOKEN_HOST,
          path: CONSUMER_OAUTH_TOKEN_PATH,
          requestEncoding: 'json',
          fixedHeaders: { 'user-agent': 'claude-cli/2.1.75' },
        },
      },
    ],
    // Public halves only: the bundle is measured and published.
    ctLogs: fixtures.ctLogs.map(({ logId, publicKeyPem }) => ({ logId, publicKeyPem })),
  };
}

export function computeTlsTrustBundleHash(bundle: UpstreamTlsTrustBundle): Hex32 {
  return sha256JcsHex(bundle);
}
