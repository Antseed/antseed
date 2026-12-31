import type { Collateral, VerifiedReport } from '@phala/dcap-qvl'
import { isTcbAcceptable } from './tcb-policy.js'

type Dcap = typeof import('@phala/dcap-qvl')
/** The library's collateral with the quoting machine's own certificate chain, which its types leave out. */
type QuoteCollateral = Collateral & { pck_certificate_chain?: string | null }

/**
 * `expiresAt` is a time of the system clock, as the dates in the documents are. That clock can be set
 * back, so `reusableUntilMs` limits the reuse by elapsed time as well.
 */
interface CacheEntry { collateral: QuoteCollateral; expiresAt: number; reusableUntilMs: number }

/** A new TCB level or revocation can go unnoticed for this long while quotes pass with cached collateral. */
const MAX_AGE_SECS = 3600
const MAX_PLATFORMS = 32

/** Collateral fetched from the PCCS that passed a quote, by platform, least recently used first. */
const cache = new Map<string, CacheEntry>()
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

const DER_INTEGER = 0x02
const DER_SEQUENCE = 0x30
const DER_UTC_TIME = 0x17
const DER_GENERALIZED_TIME = 0x18

/** Where the content of the DER element at `at` starts and ends. Throws when it isn't one of these types or runs past the end. */
function derElement(der: Buffer, at: number, ...tags: number[]): { start: number; end: number } {
  if (!tags.includes(der.readUInt8(at))) throw new Error('unexpected DER element')
  const length = der.readUInt8(at + 1)
  // From 0x80 on, the low bits count the length bytes that follow.
  const lengthBytes = length < 0x80 ? 0 : length & 0x7f
  const start = at + 2 + lengthBytes
  const end = start + (lengthBytes === 0 ? length : der.readUIntBE(at + 2, lengthBytes))
  if (end > der.length) throw new Error('truncated DER')
  return { start, end }
}

/** The next update of a CRL (RFC 5280, 5.1) in seconds. Throws, or gives NaN, when it can't be read. This doesn't check the CRL. */
function crlNextUpdate(crl: number[] | string): number {
  const der = typeof crl === 'string' ? Buffer.from(crl, 'hex') : Buffer.from(crl)
  const list = derElement(der, 0, DER_SEQUENCE)
  let at = derElement(der, list.start, DER_SEQUENCE).start
  // The version is optional.
  if (der[at] === DER_INTEGER) at = derElement(der, at, DER_INTEGER).end
  const algorithm = derElement(der, at, DER_SEQUENCE)
  const issuer = derElement(der, algorithm.end, DER_SEQUENCE)
  const thisUpdate = derElement(der, issuer.end, DER_UTC_TIME, DER_GENERALIZED_TIME)
  const nextUpdate = derElement(der, thisUpdate.end, DER_UTC_TIME, DER_GENERALIZED_TIME)
  let time = der.toString('latin1', nextUpdate.start, nextUpdate.end)
  // UTCTime has a two-digit year, 1950 to 2049.
  if (der[thisUpdate.end] === DER_UTC_TIME) time = `${time < '5' ? '20' : '19'}${time}`
  // Date.parse guesses when a time has another form.
  if (!/^\d{14}Z$/.test(time)) return NaN
  return Date.parse(time.replace(/(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)/, '$1-$2-$3T$4:$5:')) / 1000
}

/** Put an entry in the cache as the one used last. */
function store(key: string, entry: CacheEntry): void {
  cache.delete(key)
  cache.set(key, entry)
  const [oldest] = cache.keys()
  if (cache.size > MAX_PLATFORMS && oldest !== undefined) cache.delete(oldest)
}

/**
 * When collateral fetched at `fetchedAt` must be fetched again: once any of its documents is due for
 * an update, because the DCAP library before 0.5.6 doesn't check the dates of the CRLs. At once when
 * one of those dates can't be read. The age limit counts here too: elapsed time may not include sleep.
 */
function expiryOf({ tcb_info, qe_identity, pck_crl, root_ca_crl }: QuoteCollateral, fetchedAt: number): number {
  try {
    const nextUpdates = [
      ...[tcb_info, qe_identity].map((json) => Date.parse((JSON.parse(json) as { nextUpdate: string }).nextUpdate) / 1000),
      ...[pck_crl, root_ca_crl].map(crlNextUpdate),
    ]
    return nextUpdates.every(Number.isFinite) ? Math.min(...nextUpdates, fetchedAt + MAX_AGE_SECS) : fetchedAt
  } catch {
    return fetchedAt
  }
}

/**
 * Verify a quote that came without collateral. Collateral that passed an earlier quote of the same
 * platform is used again. It can only pass a quote: when it doesn't, fresh collateral from the public
 * PCCS decides. The cached one stays for other quotes until that fresh collateral has arrived.
 */
export async function verifyWithPlatformCollateral(dcap: Dcap, quote: Buffer): Promise<VerifiedReport> {
  const platform = platformOf(dcap, quote)
  if (!platform) return dcap.verify(quote, await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote), nowSecs())
  const cached = cache.get(platform.key)
  const startedAt = nowSecs()
  if (cached && startedAt < cached.expiresAt && performance.now() < cached.reusableUntilMs) {
    try {
      // The library checks the quote with the collateral's certificate chain, so it must be this machine's.
      const verified = dcap.verify(quote, { ...structuredClone(cached.collateral), pck_certificate_chain: platform.pckChain } as QuoteCollateral, startedAt)
      if (isTcbAcceptable(verified.status)) {
        store(platform.key, cached)
        return verified
      }
    } catch {
      // The collateral may be outdated for this quote.
    }
  } else {
    cache.delete(platform.key)
  }

  const thisFetch = Symbol()
  newestFetch.set(platform.key, thisFetch)
  let answer: 'none' | 'rejects the quote' | 'passes the quote' = 'none'
  try {
    const collateral = await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote)
    answer = 'rejects the quote'
    const now = nowSecs()
    const verified = dcap.verify(quote, collateral, now)
    if (isTcbAcceptable(verified.status)) {
      answer = 'passes the quote'
      const expiresAt = expiryOf(collateral, now)
      if (now < expiresAt && newestFetch.get(platform.key) === thisFetch) {
        store(platform.key, { collateral, expiresAt, reusableUntilMs: performance.now() + MAX_AGE_SECS * 1000 })
      }
    }
    return verified
  } finally {
    const rejected = answer === 'rejects the quote'
    // Collateral that this fetch was to replace is outdated once it brought any, cached or not.
    const outdated = answer !== 'none' && cache.get(platform.key) === cached
    if (rejected || outdated) cache.delete(platform.key)
    if (rejected || newestFetch.get(platform.key) === thisFetch) newestFetch.delete(platform.key)
  }
}
