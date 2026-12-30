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
 * A CRL's next update in seconds; NaN when it has none or can't be read. It is read here because
 * the DCAP library checks it only from 0.5.6 on, and decodes it differently from version to version.
 */
function crlNextUpdate(crl: number[] | string): number {
  try {
    const der = typeof crl === 'string' ? Buffer.from(crl, 'hex') : Buffer.from(crl)
    const [_signature, _issuer, _thisUpdate, nextUpdate] = tbsCertListFields(der)
    return nextUpdate ? derTime(nextUpdate) : NaN
  } catch {
    return NaN
  }
}

/** A date of a TCB info or QE identity, in seconds. */
function jsonDate(json: string, field: 'issueDate' | 'nextUpdate'): number {
  return Date.parse((JSON.parse(json) as Record<typeof field, string>)[field]) / 1000
}

/**
 * Put authenticated collateral in the place of the platform's entry, until its earliest next
 * update and at most a day. An entry whose policy was issued later stays.
 */
function remember(key: string, collateral: QuoteCollateral, now: number): void {
  const previous = cache.get(key)
  if (previous && previous.expiresAt > now
    && jsonDate(previous.collateral.tcb_info, 'issueDate') > jsonDate(collateral.tcb_info, 'issueDate')) return
  // The entry is superseded even when the new collateral can't be cached.
  cache.delete(key)
  const tcbInfoUpdate = jsonDate(collateral.tcb_info, 'nextUpdate')
  const qeIdentityUpdate = jsonDate(collateral.qe_identity, 'nextUpdate')
  const rootCrlUpdate = crlNextUpdate(collateral.root_ca_crl)
  const pckCrlUpdate = crlNextUpdate(collateral.pck_crl)
  const expiresAt = Math.min(now + MAX_AGE_SECS, tcbInfoUpdate, qeIdentityUpdate, rootCrlUpdate, pckCrlUpdate)
  // Also false for NaN: collateral with an unreadable date is not cached.
  if (!(expiresAt > now)) return
  // A copy, here and when reused: a caller may change the collateral it gets.
  cache.set(key, { collateral: structuredClone(collateral), expiresAt })
  if (cache.size > MAX_PLATFORMS) cache.delete(cache.keys().next().value!)
}

/**
 * Whether a failed DCAP check still authenticated the collateral. The library judges the TCB last,
 * after every signature of the collateral and the quote, and throws for some of its verdicts.
 */
function isTcbVerdict(err: unknown): boolean {
  return err instanceof Error && /^(No matching TCB level found$|TCB status is invalid: )/.test(err.message)
}

/**
 * Verify a quote that came without collateral, with its platform's cached collateral or else with
 * fresh collateral from the public PCCS. Cached collateral only ever passes a quote: when it
 * doesn't, fresh collateral decides. Fresh collateral that DCAP authenticated is cached whatever
 * the quote's own TCB status, so a newer policy always replaces the one before it. A quote that
 * isn't genuine can't change the cache.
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
  const collateral = await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote)
  // Read after the fetch: fresh collateral can be issued later than the check started.
  const verifiedAt = nowSecs()
  try {
    const verified = dcap.verify(quote, collateral, verifiedAt)
    if (platform) remember(platform.key, collateral, verifiedAt)
    return { verified, collateral, verifiedAt }
  } catch (err) {
    if (platform && isTcbVerdict(err)) remember(platform.key, collateral, verifiedAt)
    throw err
  }
}
