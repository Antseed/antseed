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
  /** The authority that issued the machine's certificate. */
  ca: string
}

export const COLLATERAL_PARTS = ['tcbInfo', 'qeIdentity', 'pckCrl', 'rootCrl'] as const
export type CollateralPartName = (typeof COLLATERAL_PARTS)[number]

/** A part that Intel signed and that is in date. */
export interface CollateralPart {
  /** The collateral fields it consists of. */
  fields: Partial<QuoteCollateral>
  /** In seconds. */
  issuedAt: number
  nextUpdate: number
}

interface DerElement {
  tag: number
  content: Buffer
  /** The whole element, tag and length included. */
  raw: Buffer
}
const DER_INTEGER = 0x02
const DER_UTC_TIME = 0x17
const DER_GENERALIZED_TIME = 0x18

/** The DER elements in `der`, one after another. Throws when one runs past the end. */
function derElements(der: Buffer): DerElement[] {
  const elements: DerElement[] = []
  for (let at = 0; at < der.length;) {
    const tag = der.readUInt8(at)
    const length = der.readUInt8(at + 1)
    // From 0x80 on, the low bits count the length bytes that follow.
    const lengthBytes = length < 0x80 ? 0 : length & 0x7f
    const start = at + 2 + lengthBytes
    const end = start + (length < 0x80 ? length : der.readUIntBE(at + 2, lengthBytes))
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

/** The first certificate of a PEM chain, once the chain leads to Intel's root. Throws when it doesn't. */
function trustedSigner(chain: string, root: X509Certificate, now: number): X509Certificate {
  const pems = chain.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []
  const certificates = pems.map((pem) => new X509Certificate(pem))
  certificates.forEach((certificate, i) => {
    const issuer = certificates[i + 1] ?? root
    if (!issuer.ca || !certificate.checkIssued(issuer) || !certificate.verify(issuer.publicKey)) {
      throw new Error("certificate chain does not lead to Intel's root")
    }
    if (now < Date.parse(certificate.validFrom) / 1000 || now > Date.parse(certificate.validTo) / 1000) {
      throw new Error('certificate is not in date')
    }
  })
  const [signer] = certificates
  if (!signer) throw new Error('no certificate')
  return signer
}

/** A TCB info or QE identity, once `signer` signed it. */
function signedJson(json: string, signature: number[] | string, signer: X509Certificate) {
  // Its signature is the two raw numbers, not DER.
  const key = { key: signer.publicKey, dsaEncoding: 'ieee-p1363' as const }
  if (!verifySignature('sha256', Buffer.from(json), key, toBytes(signature))) throw new Error('signature is invalid')
  const { id, fmspc, issueDate, nextUpdate } = JSON.parse(json) as { id: string; fmspc?: string; issueDate: string; nextUpdate: string }
  return { id, fmspc, issuedAt: Date.parse(issueDate) / 1000, nextUpdate: Date.parse(nextUpdate) / 1000 }
}

/** The dates of a CRL (RFC 5280, 5.1), once `issuer` signed it. */
function signedCrl(crl: number[] | string, issuer: X509Certificate) {
  const [certificateList] = derElements(toBytes(crl))
  if (!certificateList) throw new Error('empty CRL')
  const [tbsCertList, _algorithm, signature] = derElements(certificateList.content)
  if (!tbsCertList || !signature) throw new Error('incomplete CRL')
  // The signature is a BIT STRING: its first byte counts unused bits.
  if (!issuer.ca || !verifySignature('sha256', tbsCertList.raw, issuer.publicKey, signature.content.subarray(1))) {
    throw new Error('CRL signature is invalid')
  }
  const fields = derElements(tbsCertList.content)
  // The version in front is optional.
  if (fields[0]?.tag === DER_INTEGER) fields.shift()
  const [_signatureAlgorithm, _issuer, thisUpdate, nextUpdate] = fields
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
      const { id, fmspc, ...dates } = signedJson(tcb_info, tcb_info_signature, trustedSigner(tcb_info_issuer_chain, root, now))
      if (id.toLowerCase() !== platform.tee || fmspc?.toLowerCase() !== platform.fmspc) throw new Error('TCB info of another platform')
      return { fields: { tcb_info, tcb_info_signature, tcb_info_issuer_chain }, ...dates }
    },
    qeIdentity: () => {
      const { id, issuedAt, nextUpdate } = signedJson(qe_identity, qe_identity_signature, trustedSigner(qe_identity_issuer_chain, root, now))
      if (id !== (platform.tee === 'tdx' ? 'TD_QE' : 'QE')) throw new Error('identity of another enclave')
      return { fields: { qe_identity, qe_identity_signature, qe_identity_issuer_chain }, issuedAt, nextUpdate }
    },
    pckCrl: () => {
      const issuer = trustedSigner(pck_crl_issuer_chain, root, now)
      if (!issuer.subject.toLowerCase().includes(`pck ${platform.ca} ca`)) throw new Error('CRL of another authority')
      return { fields: { pck_crl, pck_crl_issuer_chain }, ...signedCrl(pck_crl, issuer) }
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
