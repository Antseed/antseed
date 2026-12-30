import type { Collateral, VerifiedReport } from '@phala/dcap-qvl'

type Dcap = typeof import('@phala/dcap-qvl')
/** The library's collateral with the quoting machine's own certificate chain, which its types leave out. */
type QuoteCollateral = Collateral & { pck_certificate_chain?: string | null }

/**
 * Intel may publish a new TCB level or revoke a certificate before the next update, so nothing is
 * reused longer than this. It also bounds the CRLs, whose dates only newer library versions check.
 */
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

/** Keep verified collateral until the next update of its TCB info or QE identity, at most a day. */
function remember(key: string, collateral: QuoteCollateral): void {
  const expiresAt = Math.min(
    nowSecs() + MAX_AGE_SECS,
    ...[collateral.tcb_info, collateral.qe_identity].map((json) => Date.parse((JSON.parse(json) as { nextUpdate: string }).nextUpdate) / 1000),
  )
  // Also false for NaN: an unreadable date is not cached.
  if (!(expiresAt > nowSecs())) return
  cache.delete(key)
  // A copy, here and when reused: a caller may change the collateral it gets.
  cache.set(key, { collateral: structuredClone(collateral), expiresAt })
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
    const collateral = { ...structuredClone(cached.collateral), pck_certificate_chain: platform.pckChain }
    try {
      return { verified: dcap.verify(quote, collateral, nowSecs()), collateral }
    } catch {
      // The collateral may be outdated for this quote: let fresh collateral decide.
    }
  }
  const collateral = await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote)
  const verified = dcap.verify(quote, collateral, nowSecs())
  if (platform) remember(platform.key, collateral)
  return { verified, collateral }
}
