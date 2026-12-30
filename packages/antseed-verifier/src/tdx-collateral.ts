import type { Collateral, VerifiedReport } from '@phala/dcap-qvl'

type Dcap = typeof import('@phala/dcap-qvl')
/** The library's collateral with the quoting machine's own certificate chain, which its types leave out. */
type QuoteCollateral = Collateral & { pck_certificate_chain?: string | null }

/** Intel may publish a new TCB level or revoke a certificate before the next update, so nothing is reused longer than this. */
const MAX_AGE_SECS = 24 * 60 * 60
/** One entry per platform model, far more than there are TDX ones. */
const MAX_PLATFORMS = 32

/** Collateral that verified a quote, by platform; the oldest entry comes first. */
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

/** A CRL's next update in seconds; NaN when it has none or can't be read. DCAP verification does not check it. */
function crlNextUpdate(dcap: Dcap, crl: number[] | string): number {
  try {
    const der = typeof crl === 'string' ? Buffer.from(crl, 'hex') : Buffer.from(crl)
    // The library returns the field with the rest of the CRL after it: a tag, a length, then the time.
    const field: Buffer = dcap.utils.CertificateList.decode(der, 'der').tbsCertList.nextUpdate
    const time = field.subarray(2, 2 + field[1]!).toString('latin1')
    // UTCTime (tag 0x17) has a two-digit year, GeneralizedTime a four-digit one.
    const parts = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(field[0] === 0x17 ? `20${time}` : time)
    return parts ? Date.parse(`${parts[1]}-${parts[2]}-${parts[3]}T${parts[4]}:${parts[5]}:${parts[6]}Z`) / 1000 : NaN
  } catch {
    return NaN
  }
}

/** Keep verified collateral until its earliest next update, at most a day. */
function remember(dcap: Dcap, key: string, collateral: QuoteCollateral): void {
  const expiresAt = Math.min(
    nowSecs() + MAX_AGE_SECS,
    ...[collateral.tcb_info, collateral.qe_identity].map((json) => Date.parse((JSON.parse(json) as { nextUpdate: string }).nextUpdate) / 1000),
    ...[collateral.root_ca_crl, collateral.pck_crl].map((crl) => crlNextUpdate(dcap, crl)),
  )
  // Also false for NaN: an unreadable date is not cached.
  if (!(expiresAt > nowSecs())) return
  cache.delete(key)
  cache.set(key, { collateral, expiresAt })
  if (cache.size > MAX_PLATFORMS) cache.delete(cache.keys().next().value!)
}

/**
 * Verify a quote that came without collateral, with its platform's cached collateral or else with
 * fresh collateral from the public PCCS. Only collateral that verified a quote is cached, so a
 * seller can't fill the cache or replace an entry with a quote that doesn't verify.
 */
export async function verifyWithPlatformCollateral(dcap: Dcap, quote: Buffer): Promise<{ verified: VerifiedReport; collateral: QuoteCollateral }> {
  const platform = platformOf(dcap, quote)
  const cached = platform && cache.get(platform.key)
  if (cached && cached.expiresAt > nowSecs()) {
    // The rest is the same for every machine of the platform; the certificate chain is this machine's.
    const collateral = { ...cached.collateral, pck_certificate_chain: platform.pckChain }
    try {
      return { verified: dcap.verify(quote, collateral, nowSecs()), collateral }
    } catch {
      // The collateral may be outdated for this quote: let fresh collateral decide.
    }
  }
  const collateral = await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote)
  const verified = dcap.verify(quote, collateral, nowSecs())
  if (platform) remember(dcap, platform.key, collateral)
  return { verified, collateral }
}
