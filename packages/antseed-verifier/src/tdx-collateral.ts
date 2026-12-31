import type { Collateral, VerifiedReport } from '@phala/dcap-qvl'
import { isTcbAcceptable } from './tcb-policy.js'

type Dcap = typeof import('@phala/dcap-qvl')
/** The library's collateral with the quoting machine's own certificate chain, which its types leave out. */
type QuoteCollateral = Collateral & { pck_certificate_chain?: string | null }

/** A new TCB level or revocation can go unnoticed for this long while quotes pass with cached collateral. */
const MAX_AGE_SECS = 24 * 3600
const MAX_PLATFORMS = 32

/** Collateral fetched from the PCCS that passed a quote, by platform, least recently used first. */
const cache = new Map<string, { collateral: QuoteCollateral; expiresAt: number }>()
/**
 * The fetch started last for each platform, while it runs. Only that one may fill the cache, and none
 * that ran while another fetch rejected a quote: overlapping answers can arrive in any order, and an
 * older one must not outlive a rejection.
 */
const newestFetch = new Map<string, symbol>()

const nowSecs = () => Math.floor(Date.now() / 1000)

/** What Intel issues collateral for, and this machine's own certificates. Undefined for a quote that doesn't carry them. */
function platformOf(dcap: Dcap, quoteBytes: Buffer): { key: string; pckChain: string } | undefined {
  try {
    const quote = dcap.Quote.parse(quoteBytes)
    const tee = quote.header.isSgx() ? 'sgx' : 'tdx'
    const fmspc = Buffer.from(dcap.intel.getFmspc(quote)).toString('hex')
    return { key: `${tee}:${fmspc}:${dcap.intel.getCa(quote)}`, pckChain: Buffer.from(quote.rawCertChain()).toString('utf8') }
  } catch {
    return undefined
  }
}

/** When collateral fetched at `fetchedAt` must be fetched again. */
function expiryOf({ tcb_info, qe_identity }: QuoteCollateral, fetchedAt: number): number {
  const nextUpdates = [tcb_info, qe_identity].map((json) => Date.parse((JSON.parse(json) as { nextUpdate: string }).nextUpdate) / 1000)
  return Math.min(...nextUpdates, fetchedAt + MAX_AGE_SECS)
}

/**
 * Verify a quote that came without collateral. Collateral that passed an earlier quote of the same
 * platform is used again. It can only pass a quote: when it doesn't, it is dropped, and fresh
 * collateral from the public PCCS decides.
 */
export async function verifyWithPlatformCollateral(dcap: Dcap, quote: Buffer): Promise<VerifiedReport> {
  const platform = platformOf(dcap, quote)
  if (!platform) return dcap.verify(quote, await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote), nowSecs())
  const cached = cache.get(platform.key)
  if (cached) {
    cache.delete(platform.key)
    const now = nowSecs()
    if (now < cached.expiresAt) {
      try {
        // The library checks the quote with the collateral's certificate chain, so it must be this machine's.
        const verified = dcap.verify(quote, { ...structuredClone(cached.collateral), pck_certificate_chain: platform.pckChain } as QuoteCollateral, now)
        if (isTcbAcceptable(verified.status)) {
          cache.set(platform.key, cached)
          return verified
        }
      } catch {
        // The collateral may be outdated for this quote.
      }
    }
  }

  const thisFetch = Symbol()
  newestFetch.set(platform.key, thisFetch)
  let collateral: QuoteCollateral | undefined
  let accepted = false
  try {
    collateral = await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote)
    const now = nowSecs()
    const verified = dcap.verify(quote, collateral, now)
    accepted = isTcbAcceptable(verified.status)
    if (accepted && newestFetch.get(platform.key) === thisFetch) {
      cache.delete(platform.key)
      cache.set(platform.key, { collateral, expiresAt: expiryOf(collateral, now) })
      const [oldest] = cache.keys()
      if (cache.size > MAX_PLATFORMS && oldest !== undefined) cache.delete(oldest)
    }
    return verified
  } finally {
    const rejected = collateral !== undefined && !accepted
    if (rejected) cache.delete(platform.key)
    if (rejected || newestFetch.get(platform.key) === thisFetch) newestFetch.delete(platform.key)
  }
}
