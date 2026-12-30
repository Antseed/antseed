import type { Collateral, VerifiedReport } from '@phala/dcap-qvl'
import { isTcbAcceptable } from './tcb-policy.js'

type Dcap = typeof import('@phala/dcap-qvl')
/** The library's collateral with the quoting machine's own certificate chain, which its types leave out. */
type QuoteCollateral = Collateral & { pck_certificate_chain?: string | null }

/** Intel may publish a new TCB level or revoke a certificate before the next update, so nothing is reused longer than this. */
const MAX_AGE_SECS = 24 * 60 * 60
/** One entry per platform model, far more than there are TDX ones. */
const MAX_PLATFORMS = 32

/** Collateral that passed a quote, by platform; the oldest entry comes first. */
const cache = new Map<string, { collateral: QuoteCollateral; expiresAt: number }>()

const nowSecs = (): number => Math.floor(Date.now() / 1000)

/** The platform the quote's certificate names, and that certificate's chain. Undefined when the quote doesn't carry one. */
function platformOf(dcap: Dcap, quote: Buffer): { key: string; pckChain: string } | undefined {
  try {
    const parsed = dcap.Quote.parse(quote)
    const fmspc = Buffer.from(dcap.intel.getFmspc(parsed)).toString('hex')
    return {
      key: `${parsed.header.isSgx() ? 'sgx' : 'tdx'}:${fmspc}:${dcap.intel.getCa(parsed)}`,
      pckChain: Buffer.from(parsed.rawCertChain()).toString('utf8'),
    }
  } catch {
    return undefined
  }
}

/** The DER element at `at`: its tag, and where its content starts and ends. Throws when it runs past the end. */
function derElement(der: Buffer, at: number): { tag: number; start: number; end: number } {
  const tag = der.readUInt8(at)
  const length = der.readUInt8(at + 1)
  // From 0x80 on, the low bits count the length bytes that follow.
  const lengthBytes = length < 0x80 ? 0 : length & 0x7f
  const start = at + 2 + lengthBytes
  const end = start + (lengthBytes === 0 ? length : der.readUIntBE(at + 2, lengthBytes))
  if (end > der.length) throw new Error('truncated DER')
  return { tag, start, end }
}

/**
 * A CRL's next update in seconds; NaN when it has none or can't be read. It is read here because
 * the DCAP library checks it only from 0.5.6 on, and decodes it differently from version to version.
 */
function crlNextUpdate(crl: number[] | string): number {
  try {
    const der = typeof crl === 'string' ? Buffer.from(crl, 'hex') : Buffer.from(crl)
    // CertificateList { tbsCertList { version?, signature, issuer, thisUpdate, nextUpdate?, ... }, ... }
    let field = derElement(der, derElement(der, derElement(der, 0).start).start)
    const fieldsToNextUpdate = field.tag === 0x02 ? 4 : 3
    for (let i = 0; i < fieldsToNextUpdate; i++) field = derElement(der, field.end)
    // UTCTime (0x17) has a two-digit year, 1950 to 2049; GeneralizedTime (0x18) a four-digit one.
    const digits = der.toString('latin1', field.start, field.end)
    const time = field.tag === 0x17 ? `${digits < '5' ? '20' : '19'}${digits}` : digits
    const parts = field.tag === 0x17 || field.tag === 0x18 ? /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(time) : null
    if (!parts) return NaN
    const [, year, month, day, hour, minute, second] = parts
    return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`) / 1000
  } catch {
    return NaN
  }
}

/** The next update of a TCB info or QE identity, in seconds. */
function jsonNextUpdate(json: string): number {
  return Date.parse((JSON.parse(json) as { nextUpdate: string }).nextUpdate) / 1000
}

/** Keep verified collateral until its earliest next update, at most a day. */
function remember(key: string, collateral: QuoteCollateral, now: number): void {
  const tcbInfoUpdate = jsonNextUpdate(collateral.tcb_info)
  const qeIdentityUpdate = jsonNextUpdate(collateral.qe_identity)
  const rootCrlUpdate = crlNextUpdate(collateral.root_ca_crl)
  const pckCrlUpdate = crlNextUpdate(collateral.pck_crl)
  const expiresAt = Math.min(now + MAX_AGE_SECS, tcbInfoUpdate, qeIdentityUpdate, rootCrlUpdate, pckCrlUpdate)
  // Also false for NaN: collateral with an unreadable date is not cached.
  if (!(expiresAt > now)) return
  cache.delete(key)
  // A copy, here and when reused: a caller may change the collateral it gets.
  cache.set(key, { collateral: structuredClone(collateral), expiresAt })
  if (cache.size > MAX_PLATFORMS) cache.delete(cache.keys().next().value!)
}

/**
 * Verify a quote that came without collateral, with its platform's cached collateral or else with
 * fresh collateral from the public PCCS. Only collateral that gave a quote an acceptable TCB status
 * is cached, so a seller can't fill the cache or replace an entry with a quote that doesn't pass.
 */
export async function verifyWithPlatformCollateral(dcap: Dcap, quote: Buffer): Promise<{ verified: VerifiedReport; collateral: QuoteCollateral }> {
  const platform = platformOf(dcap, quote)
  const cached = platform && cache.get(platform.key)
  const now = nowSecs()
  if (cached && cached.expiresAt > now) {
    // The rest is the same for every machine of the platform; the certificate chain is this machine's.
    const collateral = { ...structuredClone(cached.collateral), pck_certificate_chain: platform.pckChain }
    try {
      const verified = dcap.verify(quote, collateral, now)
      if (isTcbAcceptable(verified.status)) return { verified, collateral }
    } catch {
      // Not a verdict yet: the collateral may be outdated for this quote, so fresh collateral decides.
    }
  }
  const collateral = await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote)
  // Read after the fetch: fresh collateral can be issued later than the check started.
  const fetchedAt = nowSecs()
  const verified = dcap.verify(quote, collateral, fetchedAt)
  if (platform && isTcbAcceptable(verified.status)) remember(platform.key, collateral, fetchedAt)
  return { verified, collateral }
}
