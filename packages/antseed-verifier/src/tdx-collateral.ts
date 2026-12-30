import type { Collateral, VerifiedReport } from '@phala/dcap-qvl'
import { isTcbAcceptable } from './tcb-policy.js'

type Dcap = typeof import('@phala/dcap-qvl')
/** The library's collateral with the quoting machine's own certificate chain, which its types leave out. */
type QuoteCollateral = Collateral & { pck_certificate_chain?: string | null }

/**
 * What a TDX quote was verified with. To replay that check later, verify the same quote with this
 * collateral at this time: it shows that the verdict was right then, not that the quote is valid now.
 */
export interface TdxVerificationRecord {
  /** The DCAP collateral. */
  collateral: unknown
  /** The exact time given to the DCAP check, in seconds. */
  verifiedAt: number
}

/** Intel may publish a new TCB level or revoke a certificate before the next update, so nothing is reused longer than this. */
const MAX_AGE_SECS = 24 * 60 * 60
/** One entry per platform model, far more than there are TDX ones. */
const MAX_PLATFORMS = 32

/** Authenticated collateral by platform; the oldest entry comes first. */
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

interface DerElement { tag: number; content: Buffer }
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
    elements.push({ tag, content: der.subarray(start, end) })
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

/** The fields of a CRL's TBSCertList (RFC 5280, 5.1), without the optional version in front. */
function tbsCertListFields(crl: Buffer): DerElement[] {
  const [certificateList] = derElements(crl)
  const [tbsCertList] = derElements(certificateList!.content)
  const fields = derElements(tbsCertList!.content)
  return fields[0]?.tag === DER_INTEGER ? fields.slice(1) : fields
}

/**
 * When a CRL was issued and its next update, in seconds; NaN for a date it doesn't have or that
 * can't be read. They are read here because the DCAP library checks them only from 0.5.6 on, and
 * decodes them differently from version to version.
 */
function crlDates(crl: number[] | string): { thisUpdate: number; nextUpdate: number } {
  try {
    const der = typeof crl === 'string' ? Buffer.from(crl, 'hex') : Buffer.from(crl)
    const [_signature, _issuer, thisUpdate, nextUpdate] = tbsCertListFields(der)
    return { thisUpdate: thisUpdate ? derTime(thisUpdate) : NaN, nextUpdate: nextUpdate ? derTime(nextUpdate) : NaN }
  } catch {
    return { thisUpdate: NaN, nextUpdate: NaN }
  }
}

/** A date of a TCB info or QE identity, in seconds; NaN when it can't be read. */
function jsonDate(json: string, field: 'issueDate' | 'nextUpdate'): number {
  try {
    return Date.parse((JSON.parse(json) as Record<typeof field, string>)[field]) / 1000
  } catch {
    return NaN
  }
}

/** Whether the cached part stays: it was issued later, or the fetched one's date can't be read. */
function staysNewest(cachedIssued: number, fetchedIssued: number): boolean {
  return cachedIssued > fetchedIssued || Number.isNaN(fetchedIssued)
}

/**
 * Fetched collateral, with every part of the cached collateral that stays the newest taken from
 * there. Intel signs each part on its own, so together they are as good as one answer, and an
 * older answer can't bring back a TCB status or a certificate that a newer part took away.
 */
function newestParts(cached: QuoteCollateral, fetched: QuoteCollateral): QuoteCollateral {
  const newest = { ...fetched }
  if (staysNewest(jsonDate(cached.tcb_info, 'issueDate'), jsonDate(fetched.tcb_info, 'issueDate'))) {
    newest.tcb_info = cached.tcb_info
    newest.tcb_info_signature = cached.tcb_info_signature
    newest.tcb_info_issuer_chain = cached.tcb_info_issuer_chain
  }
  if (staysNewest(jsonDate(cached.qe_identity, 'issueDate'), jsonDate(fetched.qe_identity, 'issueDate'))) {
    newest.qe_identity = cached.qe_identity
    newest.qe_identity_signature = cached.qe_identity_signature
    newest.qe_identity_issuer_chain = cached.qe_identity_issuer_chain
  }
  if (staysNewest(crlDates(cached.pck_crl).thisUpdate, crlDates(fetched.pck_crl).thisUpdate)) {
    newest.pck_crl = cached.pck_crl
    newest.pck_crl_issuer_chain = cached.pck_crl_issuer_chain
  }
  if (staysNewest(crlDates(cached.root_ca_crl).thisUpdate, crlDates(fetched.root_ca_crl).thisUpdate)) {
    newest.root_ca_crl = cached.root_ca_crl
  }
  return newest
}

/** Put collateral in the place of the platform's entry, until its earliest next update and at most a day. */
function remember(key: string, collateral: QuoteCollateral, now: number): void {
  // The entry is superseded even when the new collateral can't be cached.
  cache.delete(key)
  const tcbInfoUpdate = jsonDate(collateral.tcb_info, 'nextUpdate')
  const qeIdentityUpdate = jsonDate(collateral.qe_identity, 'nextUpdate')
  const rootCrlUpdate = crlDates(collateral.root_ca_crl).nextUpdate
  const pckCrlUpdate = crlDates(collateral.pck_crl).nextUpdate
  const expiresAt = Math.min(now + MAX_AGE_SECS, tcbInfoUpdate, qeIdentityUpdate, rootCrlUpdate, pckCrlUpdate)
  // Also false for NaN: collateral with an unreadable date is not cached.
  if (!(expiresAt > now)) return
  // A copy, here and when reused: a caller may change the collateral it gets.
  cache.set(key, { collateral: structuredClone(collateral), expiresAt })
  if (cache.size > MAX_PLATFORMS) cache.delete(cache.keys().next().value!)
}

/**
 * Whether a failed DCAP check judged a genuine certificate or quote by the collateral, rather than
 * finding the collateral or the quote invalid. The library reports a certificate as revoked only
 * once its signature is checked, and the TCB verdicts after every signature.
 */
function isCollateralVerdict(err: unknown): boolean {
  return err instanceof Error
    && /^(Certificate is revoked$|No matching TCB level found$|TCB status is invalid: )/.test(err.message)
}

/**
 * Verify a quote that came without collateral, with its platform's cached collateral or else with
 * fresh collateral from the public PCCS. Cached collateral only ever passes a quote: when it
 * doesn't, a refresh decides, with the newest of each part. That is cached whether or not it
 * passes the quote, so a newer policy or CRL always replaces the one before it. A failed fetch or
 * a quote that isn't genuine doesn't change the cache.
 */
export async function verifyWithPlatformCollateral(
  dcap: Dcap,
  quote: Buffer,
): Promise<{ verified: VerifiedReport; collateral: QuoteCollateral; verifiedAt: number }> {
  const platform = platformOf(dcap, quote)
  const cached = platform && cache.get(platform.key)
  const now = nowSecs()
  if (cached && cached.expiresAt > now) {
    // The rest is the same for every machine of the platform; the certificate chain is this machine's.
    const collateral = { ...structuredClone(cached.collateral), pck_certificate_chain: platform.pckChain }
    try {
      const verified = dcap.verify(quote, collateral, now)
      if (isTcbAcceptable(verified.status)) return { verified, collateral, verifiedAt: now }
    } catch {
      // Not a verdict yet: the collateral may be outdated for this quote, so fresh collateral decides.
    }
  }
  const fetched = await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote)
  // Read after the fetch: fresh collateral can be issued later than the check started, and another
  // check may have refreshed the entry meanwhile.
  const verifiedAt = nowSecs()
  const current = platform && cache.get(platform.key)
  const collateral = current && current.expiresAt > verifiedAt ? newestParts(structuredClone(current.collateral), fetched) : fetched
  try {
    const verified = dcap.verify(quote, collateral, verifiedAt)
    if (platform) remember(platform.key, collateral, verifiedAt)
    return { verified, collateral, verifiedAt }
  } catch (err) {
    if (platform && isCollateralVerdict(err)) remember(platform.key, collateral, verifiedAt)
    throw err
  }
}
