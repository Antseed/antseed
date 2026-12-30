/**
 * Simulated TDX quotes over a real ECDSA P-256 X.509 chain (SPEC section 3.3).
 *
 * Only the silicon is simulated. The certificate chain, the signatures and the
 * RTMR extend semantics are real, and `VerifyQuoteFn` matches the DCAP boundary
 * in `packages/antseed-verifier/src/caps/tee-tdx.ts`.
 */
import { X509Certificate, sign as nodeSign, verify as nodeVerify, type KeyObject } from 'node:crypto';
import type {
  HardwareQuoteProvider,
  RawTdxVerification,
  TcbStatus,
  TdMeasurements,
  VerifyQuoteFn,
} from '../types.js';
import { mintCertificate, type CertificateCredential } from '../tls/ca-fixtures.js';
import { concatBytes, sha384, u16be, u32be, u64be, u8, utf8Bytes } from './canonical.js';

const QUOTE_MAGIC = utf8Bytes('ASTX');
const QUOTE_VERSION = 4;
const TEE_TYPE_TDX = 0x0000_0081;
export const QUOTE_BODY_BYTES = 331;

/** Index = wire `tcbStatusCode`. */
const TCB_STATUS_CODES: readonly TcbStatus[] = [
  'UpToDate', 'SWHardeningNeeded', 'OutOfDate', 'Revoked', 'Unknown',
];

export class QuoteVerificationError extends Error {
  override readonly name = 'QuoteVerificationError';
}

// ---------------------------------------------------------------------------
// Authority (silicon vendor)
// ---------------------------------------------------------------------------

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface CertValidity {
  notBeforeMs: number;
  notAfterMs: number;
}

/** Holds the simulated silicon root key and issues PCK certificates. */
export class SimulatedTdxAuthority {
  private constructor(private readonly root: CertificateCredential) {}

  /** A second instance is a rogue authority: same subject name, different key. */
  static create(): SimulatedTdxAuthority {
    const now = Date.now();
    return new SimulatedTdxAuthority(mintCertificate({
      commonName: 'Antseed Simulated Silicon Root CA',
      profile: 'root',
      notBeforeMs: now - 30 * DAY_MS,
      notAfterMs: now + 3650 * DAY_MS,
    }));
  }

  get rootCaPem(): string {
    return this.root.certPem;
  }

  issuePck(validity?: CertValidity): CertificateCredential {
    const now = Date.now();
    return mintCertificate({
      commonName: 'Antseed Simulated PCK Certificate',
      profile: 'signer',
      issuer: this.root,
      ...(validity ?? { notBeforeMs: now - HOUR_MS, notAfterMs: now + 365 * DAY_MS }),
    });
  }
}

// ---------------------------------------------------------------------------
// Quote provider (one simulated TD)
// ---------------------------------------------------------------------------

export interface SimulatedTdxQuoteProviderOptions {
  authority: SimulatedTdxAuthority;
  /** Defaults to a currently valid PCK from `authority`. */
  pck?: CertificateCredential;
  tcbStatus?: TcbStatus;
  debug?: boolean;
  mrTd?: Uint8Array;
  rtMr0?: Uint8Array;
  rtMr1?: Uint8Array;
  rtMr2?: Uint8Array;
  nowSecs?: () => number;
}

function measurement(value: Uint8Array | undefined, label: string): Buffer {
  const bytes = value === undefined ? sha384(utf8Bytes(`antseed-simulated-${label}`)) : Buffer.from(value);
  if (bytes.length !== 48) throw new RangeError(`${label} must be 48 bytes`);
  return bytes;
}

export class SimulatedTdxQuoteProvider implements HardwareQuoteProvider {
  private readonly pck: CertificateCredential;
  private readonly tcbStatusCode: number;
  private readonly debug: boolean;
  private readonly mrTd: Buffer;
  private readonly rtMr0: Buffer;
  private readonly rtMr1: Buffer;
  private readonly rtMr2: Buffer;
  private readonly nowSecs: () => number;
  private rtMr3: Buffer = Buffer.alloc(48);

  constructor(options: SimulatedTdxQuoteProviderOptions) {
    this.pck = options.pck ?? options.authority.issuePck();
    this.tcbStatusCode = TCB_STATUS_CODES.indexOf(options.tcbStatus ?? 'UpToDate');
    if (this.tcbStatusCode < 0) throw new TypeError('unknown TCB status');
    this.debug = options.debug ?? false;
    this.mrTd = measurement(options.mrTd, 'mrTd');
    this.rtMr0 = measurement(options.rtMr0, 'rtMr0');
    this.rtMr1 = measurement(options.rtMr1, 'rtMr1');
    this.rtMr2 = measurement(options.rtMr2, 'rtMr2');
    this.nowSecs = options.nowSecs ?? (() => Math.floor(Date.now() / 1000));
  }

  /** `TDG.MR.RTMR.EXTEND`: rtMr3 = SHA-384(rtMr3 || eventDigest48) */
  extendRtmr3(eventDigest48: Uint8Array): void {
    if (eventDigest48.length !== 48) throw new RangeError('RTMR event digest must be 48 bytes');
    this.rtMr3 = sha384(concatBytes(this.rtMr3, eventDigest48));
  }

  getMeasurements(): Omit<TdMeasurements, 'reportData'> {
    return {
      mrTd: Uint8Array.from(this.mrTd),
      rtMr0: Uint8Array.from(this.rtMr0),
      rtMr1: Uint8Array.from(this.rtMr1),
      rtMr2: Uint8Array.from(this.rtMr2),
      rtMr3: Uint8Array.from(this.rtMr3),
      debug: this.debug,
    };
  }

  async generateQuote(reportData: Uint8Array): Promise<Uint8Array> {
    if (reportData.length !== 64) throw new RangeError('reportData must be 64 bytes');
    const tdAttributes = Buffer.alloc(8);
    tdAttributes[0] = this.debug ? 0x01 : 0x00;
    const quoteBody = concatBytes(
      QUOTE_MAGIC,
      u16be(QUOTE_VERSION),
      u32be(TEE_TYPE_TDX),
      u8(this.tcbStatusCode),
      tdAttributes,
      this.mrTd,
      this.rtMr0,
      this.rtMr1,
      this.rtMr2,
      this.rtMr3,
      reportData,
      u64be(this.nowSecs()),
    );
    const sigDer = nodeSign('sha256', quoteBody, this.pck.privateKeyPem);
    return new Uint8Array(concatBytes(
      quoteBody,
      u32be(this.pck.certDer.length), this.pck.certDer,
      u32be(sigDer.length), sigDer,
    ));
  }
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

class QuoteReader {
  private pos = 0;
  constructor(private readonly buf: Buffer) {}

  take(length: number): Buffer {
    if (length > this.buf.length - this.pos) throw new QuoteVerificationError('truncated quote');
    const out = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return out;
  }
  takeLengthPrefixed(): Buffer {
    return this.take(this.take(4).readUInt32BE());
  }
  assertEnd(): void {
    if (this.pos !== this.buf.length) throw new QuoteVerificationError('trailing bytes after quote');
  }
}

function parseQuoteBody(body: Buffer): RawTdxVerification {
  const r = new QuoteReader(body);
  if (!r.take(4).equals(QUOTE_MAGIC)) throw new QuoteVerificationError('bad quote magic');
  if (r.take(2).readUInt16BE() !== QUOTE_VERSION) throw new QuoteVerificationError('bad quote version');
  if (r.take(4).readUInt32BE() !== TEE_TYPE_TDX) throw new QuoteVerificationError('bad TEE type');
  const status = TCB_STATUS_CODES[r.take(1).readUInt8()];
  if (status === undefined) throw new QuoteVerificationError('bad TCB status code');
  const tdAttributes = r.take(8);
  const td: TdMeasurements = {
    mrTd: Uint8Array.from(r.take(48)),
    rtMr0: Uint8Array.from(r.take(48)),
    rtMr1: Uint8Array.from(r.take(48)),
    rtMr2: Uint8Array.from(r.take(48)),
    rtMr3: Uint8Array.from(r.take(48)),
    reportData: Uint8Array.from(r.take(64)),
    debug: (tdAttributes[0]! & 0x01) === 1,
  };
  r.take(8); // issuedAtSecs: signed but informational; freshness comes from the nonce
  r.assertEnd();
  return { status, td };
}

function isP256(key: KeyObject): boolean {
  return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
}

/** Throws `QuoteVerificationError` on any structural, chain, validity or signature failure. */
export function createSimulatedVerifyQuoteFn(pinnedRootCaPem: string): VerifyQuoteFn {
  const rootCert = new X509Certificate(pinnedRootCaPem);
  if (!rootCert.ca || !isP256(rootCert.publicKey)) {
    throw new QuoteVerificationError('pinned root must be a P-256 CA certificate');
  }

  return async (quote, _collateral, nowSecs) => {
    const reader = new QuoteReader(Buffer.from(quote));
    const quoteBody = reader.take(QUOTE_BODY_BYTES);
    const pckDer = reader.takeLengthPrefixed();
    const sigDer = reader.takeLengthPrefixed();
    reader.assertEnd();
    const result = parseQuoteBody(quoteBody);

    let pck: X509Certificate;
    try {
      pck = new X509Certificate(pckDer);
    } catch {
      throw new QuoteVerificationError('malformed PCK certificate');
    }
    // OpenSSL ignores bytes after the certificate; the wire format does not allow them.
    if (!pck.raw.equals(pckDer)) throw new QuoteVerificationError('non-canonical PCK certificate');
    if (!pck.checkIssued(rootCert) || !pck.verify(rootCert.publicKey)) {
      throw new QuoteVerificationError('PCK certificate not issued by the pinned root');
    }
    if (pck.ca || !isP256(pck.publicKey)) {
      throw new QuoteVerificationError('PCK must be a P-256 end-entity certificate');
    }
    const pckValidFromSecs = Date.parse(pck.validFrom) / 1000;
    const pckValidToSecs = Date.parse(pck.validTo) / 1000;
    if (!(pckValidFromSecs <= nowSecs && nowSecs <= pckValidToSecs)) {
      throw new QuoteVerificationError('PCK certificate outside its validity window');
    }
    if (!nodeVerify('sha256', quoteBody, pck.publicKey, sigDer)) {
      throw new QuoteVerificationError('quote signature invalid');
    }
    return result;
  };
}
