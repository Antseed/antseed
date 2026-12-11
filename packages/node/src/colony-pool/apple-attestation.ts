import { X509Certificate, createHash } from 'node:crypto';

/**
 * Apple Managed Device Attestation (MDA): an Apple-signed certificate the
 * pool operator's own MDM obtains from an enrolled Mac, vouching for its
 * serial number and security state (docs/protocol/colony-pool.md, "Apple-verified Macs").
 *
 * It vouches for the Mac, not for where a worker's keys are: the attestation
 * answers a nonce naming the worker and its keys, but the MDM sends that
 * nonce to whichever Mac the operator bound to the worker, and no key the
 * worker holds is in the certificate. That a worker's keys live on the Mac
 * rests on the operator's binding.
 */

/** Apple Enterprise Attestation Root CA (https://www.apple.com/certificateauthority/), SHA-256 CC:F5:9E:F8:…:F0:5B. */
export const APPLE_ENTERPRISE_ATTESTATION_ROOT_CA = `-----BEGIN CERTIFICATE-----
MIICJDCCAamgAwIBAgIUQsDCuyxyfFxeq/bxpm8frF15hzcwCgYIKoZIzj0EAwMw
UTEtMCsGA1UEAwwkQXBwbGUgRW50ZXJwcmlzZSBBdHRlc3RhdGlvbiBSb290IENB
MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzAeFw0yMjAyMTYxOTAx
MjRaFw00NzAyMjAwMDAwMDBaMFExLTArBgNVBAMMJEFwcGxlIEVudGVycHJpc2Ug
QXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UE
BhMCVVMwdjAQBgcqhkjOPQIBBgUrgQQAIgNiAAT6Jigq+Ps9Q4CoT8t8q+UnOe2p
oT9nRaUfGhBTbgvqSGXPjVkbYlIWYO+1zPk2Sz9hQ5ozzmLrPmTBgEWRcHjA2/y7
7GEicps9wn2tj+G89l3INNDKETdxSPPIZpPj8VmjQjBAMA8GA1UdEwEB/wQFMAMB
Af8wHQYDVR0OBBYEFPNqTQGd8muBpV5du+UIbVbi+d66MA4GA1UdDwEB/wQEAwIB
BjAKBggqhkjOPQQDAwNpADBmAjEA1xpWmTLSpr1VH4f8Ypk8f3jMUKYz4QPG8mL5
8m9sX/b2+eXpTv2pH4RZgJjucnbcAjEA4ZSB6S45FlPuS/u4pTnzoz632rA+xW/T
ZwFEh9bhKjJ+5VQ9/Do1os0u3LEkgN/r
-----END CERTIFICATE-----`;

/**
 * Attestation certificate extensions (Apple Platform Security, "Managed
 * Device Attestation"; Apple's device-management schema for
 * `DevicePropertiesAttestation`). Identity and version values are bare UTF-8.
 */
const OID = {
  serialNumber: '1.2.840.113635.100.8.9.1',
  udid: '1.2.840.113635.100.8.9.2',
  osVersion: '1.2.840.113635.100.8.10.1',
  sepOsVersion: '1.2.840.113635.100.8.10.2',
  freshnessCode: '1.2.840.113635.100.8.11.1',
  sipEnabled: '1.2.840.113635.100.8.13.1',
  secureBoot: '1.2.840.113635.100.8.13.2',
  thirdPartyKexts: '1.2.840.113635.100.8.13.3',
} as const;

/** What the pool forwards to buyers: the MDM's DevicePropertiesAttestation answer and the challenge it answered. */
export interface DeviceAttestation {
  /** Base64 DER certificates, leaf first, as the MDM returned them. */
  chain: string[];
  /** The pool's challenge; the freshness code is deviceAttestationNonce(subject, challenge). */
  challenge: string;
}

export interface DeviceAttestationReport {
  serialNumber: string | null;
  udid: string | null;
  osVersion: string | null;
  sipEnabled: boolean | null;
  secureBoot: string | null;
  thirdPartyKexts: boolean | null;
  /** When Apple issued the leaf (unix seconds). */
  issued: number;
}

/**
 * Apple issues a new DeviceInformation attestation for a device at most once
 * every 7 days; until then it returns the cached one, whatever nonce the MDM
 * sends. Pools ask again once an attestation is this old.
 */
export const APPLE_ATTESTATION_REISSUE_S = 7 * 24 * 3600;
/** Oldest Apple attestation buyers and pools accept: the reissue interval plus a day to fetch the next. */
export const DEVICE_ATTESTATION_MAX_AGE_S = 8 * 24 * 3600;

/** The worker an attestation is asked for, with the keys its certificate names. */
export interface DeviceAttestationSubject {
  worker: string;
  /** The encryption key buyers seal requests to. */
  key: string;
  attestationKey: string;
}

function subjectLines({ worker, key, attestationKey }: DeviceAttestationSubject): string {
  return `${worker.toLowerCase()}\n${key.toLowerCase()}\n${attestationKey.toLowerCase()}`;
}

/**
 * The challenge a pool sends for a worker's Mac. It is derived, not random,
 * so the cached attestation Apple returns within its reissue interval still
 * answers it, also after the worker reconnects or the pool restarts. Freshness
 * comes from the leaf's issue time; the nonce names the worker and both its
 * keys, so new keys need Apple's next issuance.
 */
export function deviceAttestationChallenge(subject: DeviceAttestationSubject, udid: string): string {
  return createHash('sha256')
    .update(`antseed-device-challenge/v2\n${subjectLines(subject)}\n${udid}`)
    .digest('hex');
}

/**
 * The 32-byte `DeviceAttestationNonce` the pool's MDM sends. It names the
 * worker, the key buyers seal to and its attestation key, so an attestation
 * fetched for one worker or key can't be presented for another, and buyers
 * can recompute it. Apple puts it in the leaf's freshness code as sent.
 */
export function deviceAttestationNonce(subject: DeviceAttestationSubject, challenge: string): Buffer {
  return createHash('sha256')
    .update(`antseed-device-attestation/v2\n${subjectLines(subject)}\n${challenge}`)
    .digest();
}

// ── minimal DER reader: enough to walk to a certificate's extensions ──

interface Tlv { tag: number; start: number; end: number; next: number }

function readTlv(der: Buffer, offset: number): Tlv {
  const tag = der[offset]!;
  let length = der[offset + 1]!;
  let start = offset + 2;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    if (bytes === 0 || bytes > 4) throw new Error('Unsupported DER length');
    length = 0;
    for (let i = 0; i < bytes; i++) length = length * 256 + der[start + i]!;
    start += bytes;
  }
  const end = start + length;
  if (end > der.length) throw new Error('Truncated DER');
  return { tag, start, end, next: end };
}

function children(der: Buffer, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  for (let offset = parent.start; offset < parent.end;) {
    const child = readTlv(der, offset);
    out.push(child);
    offset = child.next;
  }
  return out;
}

function decodeOid(bytes: Buffer): string {
  const parts = [Math.floor(bytes[0]! / 40), bytes[0]! % 40];
  let value = 0;
  for (const byte of bytes.subarray(1)) {
    value = value * 128 + (byte & 0x7f);
    if (!(byte & 0x80)) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join('.');
}

/** Extension OID → raw extnValue contents. */
function extensions(der: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const tbs = children(der, readTlv(der, 0))[0]!;
  const explicit = children(der, tbs).find((field) => field.tag === 0xa3);
  if (!explicit) return out;
  for (const extension of children(der, children(der, explicit)[0]!)) {
    const fields = children(der, extension);
    const oid = fields[0]!;
    const value = fields[fields.length - 1]!;
    if (oid.tag !== 0x06 || value.tag !== 0x04) continue;
    out.set(decodeOid(der.subarray(oid.start, oid.end)), der.subarray(value.start, value.end));
  }
  return out;
}

function text(value: Buffer | undefined): string | null {
  return value ? value.toString('utf-8') : null;
}

/**
 * A status Apple documents as a number (SIP: 0 on, 1 off; third-party kernel
 * extensions: 0 none allowed, anything else some), as a DER INTEGER or as
 * decimal text. Anything else reads as unknown, which fails the policy.
 */
function statusCode(value: Buffer | undefined): number | null {
  if (!value || value.length === 0) return null;
  if (value[0] === 0x02 && value.length >= 3 && value.length <= 6 && value[1] === value.length - 2) {
    // A small non-negative INTEGER; a negative one is no status Apple documents.
    if (value[2]! & 0x80) return null;
    return value.subarray(2).reduce((n, byte) => n * 256 + byte, 0);
  }
  const digits = value.toString('utf-8').trim();
  return /^\d{1,9}$/.test(digits) ? Number(digits) : null;
}

/** Apple's Secure Boot status (`Full Security`, `Reduced Security` or `Permissive Security`), lowercase. */
function secureBootLevel(value: Buffer | undefined): string | null {
  if (!value || value.length === 0) return null;
  return value.toString('utf-8').trim().toLowerCase();
}

export interface DeviceAttestationPolicy extends DeviceAttestationSubject {
  /** The device the worker says it runs on (from its signed attestation). */
  serialNumber: string;
  /** Oldest acceptable leaf, in seconds before now. */
  maxAgeS: number;
  now?: number;
  /** Trust anchors; Apple's root unless a test overrides it. */
  roots?: string[];
}

/**
 * Verifies an MDA chain: it chains to Apple's root, is fresh, answers the
 * nonce for this worker and its keys, names the worker's Mac, and reports
 * SIP on, full Secure Boot and no third-party kernel extensions: anything
 * less lets code outside Apple's signed system read the worker's memory.
 * It does not prove the worker's keys are on that Mac (see above).
 */
export function verifyDeviceAttestation(
  attestation: DeviceAttestation,
  policy: DeviceAttestationPolicy,
): { valid: boolean; report?: DeviceAttestationReport; reason?: string; validUntil?: number } {
  const fail = (reason: string) => ({ valid: false, reason });
  const now = policy.now ?? Math.floor(Date.now() / 1000);
  let certs: X509Certificate[];
  let roots: X509Certificate[];
  try {
    certs = attestation.chain.map((b64) => new X509Certificate(Buffer.from(b64, 'base64')));
    roots = (policy.roots ?? [APPLE_ENTERPRISE_ATTESTATION_ROOT_CA]).map((pem) => new X509Certificate(pem));
  } catch {
    return fail('device attestation is not a certificate chain');
  }
  if (certs.length === 0) return fail('device attestation is empty');

  for (const cert of certs) {
    const from = Date.parse(cert.validFrom) / 1000;
    const to = Date.parse(cert.validTo) / 1000;
    if (!(from <= now + 60 && now <= to)) return fail('device attestation certificate is not valid now');
  }
  for (let i = 0; i < certs.length - 1; i++) {
    if (!certs[i + 1]!.ca || !certs[i]!.checkIssued(certs[i + 1]!) || !certs[i]!.verify(certs[i + 1]!.publicKey)) {
      return fail('device attestation chain is broken');
    }
  }
  const top = certs[certs.length - 1]!;
  const anchored = roots.some((root) => top.raw.equals(root.raw) || (top.checkIssued(root) && top.verify(root.publicKey)));
  if (!anchored) return fail('device attestation does not chain to Apple');

  let ext: Map<string, Buffer>;
  try {
    ext = extensions(certs[0]!.raw);
  } catch {
    return fail('device attestation certificate is malformed');
  }
  // For a DeviceInformation attestation the freshness code is the DeviceAttestationNonce itself, unhashed
  // (Apple Platform Security, "Managed Device Attestation"); only ACME's device-attest-01 hashes its token.
  const expected = deviceAttestationNonce(policy, attestation.challenge);
  if (!ext.get(OID.freshnessCode)?.equals(expected)) return fail('device attestation answers another challenge');

  const sip = statusCode(ext.get(OID.sipEnabled));
  const kexts = statusCode(ext.get(OID.thirdPartyKexts));
  const report: DeviceAttestationReport = {
    serialNumber: text(ext.get(OID.serialNumber)),
    udid: text(ext.get(OID.udid)),
    osVersion: text(ext.get(OID.osVersion)),
    sipEnabled: sip === null ? null : sip === 0,
    secureBoot: secureBootLevel(ext.get(OID.secureBoot)),
    thirdPartyKexts: kexts === null ? null : kexts !== 0,
    issued: Math.floor(Date.parse(certs[0]!.validFrom) / 1000),
  };
  if (report.issued < now - policy.maxAgeS) return fail('device attestation is stale');
  if (report.serialNumber === null || report.serialNumber !== policy.serialNumber) {
    return fail('device attestation is for another Mac');
  }
  if (report.sipEnabled !== true) return { valid: false, report, reason: 'Apple reports SIP off on this Mac' };
  if (report.secureBoot !== 'full security') {
    return { valid: false, report, reason: 'Apple does not report full Secure Boot on this Mac' };
  }
  if (report.thirdPartyKexts !== false) {
    return { valid: false, report, reason: 'Apple does not report third-party kernel extensions off on this Mac' };
  }
  // Until the leaf grows too old or a certificate in the chain expires.
  const validUntil = Math.min(report.issued + policy.maxAgeS, ...certs.map((cert) => Math.floor(Date.parse(cert.validTo) / 1000)));
  return { valid: true, report, validUntil };
}

export function isDeviceAttestation(value: unknown): value is DeviceAttestation {
  if (typeof value !== 'object' || value === null) return false;
  const a = value as Record<string, unknown>;
  return Array.isArray(a['chain']) && a['chain'].every((c) => typeof c === 'string') && typeof a['challenge'] === 'string';
}
