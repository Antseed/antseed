import { X509Certificate, verify as verifySignature } from 'node:crypto'
import type { Collateral } from '@phala/dcap-qvl'

/**
 * The parts of Intel's TDX collateral, each checked on its own. Intel signs the TCB info, the QE
 * identity and the two CRLs separately, so whether a part is genuine doesn't depend on a quote.
 * The DCAP library can't tell: it stops at the first problem of a quote, and before 0.5.6 it
 * doesn't check a CRL's signature or dates at all.
 */

/** The library's collateral with the quoting machine's own certificate chain, which its types leave out. */
export type QuoteCollateral = Collateral & { pck_certificate_chain?: string | null }

/** What the collateral must be for. */
export interface Platform {
  tee: 'tdx' | 'sgx'
  /** Hex, lower case. */
  fmspc: string
  /** The authority that issued the machine's certificate: `platform` or `processor`. */
  ca: string
}

/** The parts that are the same for many platforms. */
export const SHARED_PARTS = ['qeIdentity', 'pckCrl', 'rootCrl'] as const
export const COLLATERAL_PARTS = ['tcbInfo', ...SHARED_PARTS] as const
export type SharedPartName = (typeof SHARED_PARTS)[number]
export type CollateralPartName = (typeof COLLATERAL_PARTS)[number]

/** In seconds. */
interface PartDates {
  issuedAt: number
  nextUpdate: number
}

/** A part that Intel signed and that is in date. */
export interface CollateralPart extends PartDates {
  /** The collateral fields it consists of. */
  fields: Partial<QuoteCollateral>
}

interface DerElement {
  tag: number
  content: Buffer
  /** The whole element, tag and length included. */
  raw: Buffer
}
const DER_INTEGER = 0x02
const DER_BIT_STRING = 0x03
const DER_SEQUENCE = 0x30
const DER_UTC_TIME = 0x17
const DER_GENERALIZED_TIME = 0x18

/** The DER elements in `der`, one after another. Throws when one runs past the end or its length isn't in the shortest form. */
function derElements(der: Buffer): DerElement[] {
  const elements: DerElement[] = []
  for (let at = 0; at < der.length;) {
    const tag = der.readUInt8(at)
    const length = der.readUInt8(at + 1)
    // From 0x80 on, the low bits count the length bytes that follow.
    const lengthBytes = length < 0x80 ? 0 : length & 0x7f
    const size = length < 0x80 ? length : der.readUIntBE(at + 2, lengthBytes)
    if (lengthBytes > 0 && (size < 0x80 || der.readUInt8(at + 2) === 0)) throw new Error('length is not in the shortest form')
    const start = at + 2 + lengthBytes
    const end = start + size
    if (end > der.length) throw new Error('truncated DER')
    elements.push({ tag, content: der.subarray(start, end), raw: der.subarray(at, end) })
    at = end
  }
  return elements
}

/** An X.509 Time in seconds; NaN when it is something else. */
function derTime({ tag, content }: DerElement): number {
  let time = content.toString('latin1')
  // UTCTime has a two-digit year, 1950 to 2049.
  if (tag === DER_UTC_TIME) time = `${time < '5' ? '20' : '19'}${time}`
  else if (tag !== DER_GENERALIZED_TIME) return NaN
  const parts = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(time)
  if (!parts) return NaN
  const [, year, month, day, hour, minute, second] = parts
  return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`) / 1000
}

function toBytes(value: number[] | string): Buffer {
  return typeof value === 'string' ? Buffer.from(value, 'hex') : Buffer.from(value)
}

/**
 * The first certificate of a PEM chain, once the chain leads to Intel's root and the certificate
 * has this common name: every TDX machine has a certificate under that root too. `issuerChain` is
 * that chain in one form, always with the root and only once. A chain needs neither to be genuine,
 * but the DCAP library can refuse it, and then a cached part would fail every quote.
 */
function trustedSigner(chain: string, commonName: string, root: X509Certificate, now: number): { signer: X509Certificate; issuerChain: string } {
  const pems = chain.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []
  const certificates = pems.map((pem) => new X509Certificate(pem))
  certificates.forEach((certificate, i) => {
    const issuer = certificates[i + 1] ?? root
    if (!issuer.ca || !certificate.checkIssued(issuer) || !certificate.verify(issuer.publicKey)) {
      throw new Error("certificate chain does not lead to Intel's root")
    }
    // Also fails for a date that can't be read.
    if (!(now >= Date.parse(certificate.validFrom) / 1000 && now <= Date.parse(certificate.validTo) / 1000)) {
      throw new Error('certificate is not in date')
    }
  })
  const [signer] = certificates
  if (!signer?.subject.split('\n').includes(`CN=${commonName}`)) throw new Error('signed by another certificate')
  const belowRoot = certificates.filter(({ raw }) => !raw.equals(root.raw))
  return { signer, issuerChain: [...belowRoot, root].join('') }
}

/** A TCB info or QE identity, once Intel's signer for these signed it. */
function signedJson(json: string, signature: number[] | string, chain: string, root: X509Certificate, now: number) {
  const { signer, issuerChain } = trustedSigner(chain, 'Intel SGX TCB Signing', root, now)
  if (signer.ca) throw new Error('signed by an authority')
  // Its signature is the two raw numbers, not DER.
  const key = { key: signer.publicKey, dsaEncoding: 'ieee-p1363' as const }
  if (!verifySignature('sha256', Buffer.from(json), key, toBytes(signature))) throw new Error('signature is invalid')
  const { id, fmspc, issueDate, nextUpdate } = JSON.parse(json) as { id: string; fmspc?: string; issueDate: string; nextUpdate: string }
  const dates: PartDates = { issuedAt: Date.parse(issueDate) / 1000, nextUpdate: Date.parse(nextUpdate) / 1000 }
  return { id, fmspc, issuerChain, dates }
}

/** The only elements in `der`, which must have these tags. */
function exactElements<Tags extends number[]>(der: Buffer, ...tags: Tags): { [i in keyof Tags]: DerElement } {
  const elements = derElements(der)
  if (elements.length !== tags.length || elements.some(({ tag }, i) => tag !== tags[i])) throw new Error('unexpected DER structure')
  return elements as { [i in keyof Tags]: DerElement }
}

/**
 * The dates of a CRL (RFC 5280, 5.1), once `issuer` signed it. The signature doesn't cover the
 * bytes around the signed part, and the DCAP library before 0.5.6 ignores a CRL it can't read, so
 * those bytes must be exactly what the RFC says.
 */
function signedCrl(crl: number[] | string, issuer: X509Certificate): PartDates {
  const [certificateList] = exactElements(toBytes(crl), DER_SEQUENCE)
  const [tbsCertList, algorithm, signature] = exactElements(certificateList.content, DER_SEQUENCE, DER_SEQUENCE, DER_BIT_STRING)
  // The first byte of a BIT STRING counts its unused bits.
  if (signature.content.readUInt8(0) !== 0) throw new Error('CRL signature has unused bits')
  if (!issuer.ca || !verifySignature('sha256', tbsCertList.raw, issuer.publicKey, signature.content.subarray(1))) {
    throw new Error('CRL signature is invalid')
  }
  const fields = derElements(tbsCertList.content)
  // The version in front is optional.
  if (fields[0]?.tag === DER_INTEGER) fields.shift()
  const [signedAlgorithm, _issuer, thisUpdate, nextUpdate] = fields
  if (!signedAlgorithm?.raw.equals(algorithm.raw)) throw new Error('CRL names two signature algorithms')
  if (!thisUpdate || !nextUpdate) throw new Error('CRL without dates')
  return { issuedAt: derTime(thisUpdate), nextUpdate: derTime(nextUpdate) }
}

/** The parts of `collateral` that Intel signed for this platform and that are in date. The others are left out. */
export function authenticParts(
  collateral: QuoteCollateral,
  platform: Platform,
  rootDer: Buffer,
  now: number,
): Partial<Record<CollateralPartName, CollateralPart>> {
  const root = new X509Certificate(rootDer)
  const { tcb_info, tcb_info_signature, tcb_info_issuer_chain } = collateral
  const { qe_identity, qe_identity_signature, qe_identity_issuer_chain } = collateral
  const { pck_crl, pck_crl_issuer_chain, root_ca_crl } = collateral
  const readers: Record<CollateralPartName, () => CollateralPart> = {
    tcbInfo: () => {
      const { id, fmspc, issuerChain, dates } = signedJson(tcb_info, tcb_info_signature, tcb_info_issuer_chain, root, now)
      if (id.toLowerCase() !== platform.tee || fmspc?.toLowerCase() !== platform.fmspc) throw new Error('TCB info of another platform')
      return { fields: { tcb_info, tcb_info_signature, tcb_info_issuer_chain: issuerChain }, ...dates }
    },
    qeIdentity: () => {
      const { id, issuerChain, dates } = signedJson(qe_identity, qe_identity_signature, qe_identity_issuer_chain, root, now)
      if (id !== (platform.tee === 'tdx' ? 'TD_QE' : 'QE')) throw new Error('identity of another enclave')
      return { fields: { qe_identity, qe_identity_signature, qe_identity_issuer_chain: issuerChain }, ...dates }
    },
    pckCrl: () => {
      const { signer, issuerChain } = trustedSigner(pck_crl_issuer_chain, `Intel SGX PCK ${platform.ca === 'platform' ? 'Platform' : 'Processor'} CA`, root, now)
      return { fields: { pck_crl, pck_crl_issuer_chain: issuerChain }, ...signedCrl(pck_crl, signer) }
    },
    rootCrl: () => ({ fields: { root_ca_crl }, ...signedCrl(root_ca_crl, root) }),
  }
  const parts: Partial<Record<CollateralPartName, CollateralPart>> = {}
  for (const name of COLLATERAL_PARTS) {
    try {
      const part = readers[name]()
      // Also false for a date that can't be read.
      if (part.issuedAt <= now && now < part.nextUpdate) parts[name] = part
    } catch {
      // Not Intel's, or unreadable.
    }
  }
  return parts
}
