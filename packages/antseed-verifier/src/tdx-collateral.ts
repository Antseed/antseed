import type { Collateral, VerifiedReport } from '@phala/dcap-qvl'
import { isTcbAcceptable } from './tcb-policy.js'

type Dcap = typeof import('@phala/dcap-qvl')
/** The library's collateral with the quoting machine's own certificate chain, which its types leave out. */
type QuoteCollateral = Collateral & { pck_certificate_chain?: string | null }

/**
 * `expiresAt` is a time of the system clock, as the dates in the documents are. That clock can be set
 * back, so `reusableUntilMs` is the same limit in elapsed time.
 */
interface CacheEntry { collateral: QuoteCollateral; crls: Crl[]; expiresAt: number; reusableUntilMs: number }
/** Who issued a CRL, and its dates in seconds. */
interface Crl { issuer: string; thisUpdate: number; nextUpdate: number }

/** A new TCB level or revocation can go unnoticed for this long by checks that may use cached collateral. */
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
/**
 * When the newest CRL fetched from each issuer was issued. Platforms share these CRLs, so a fetch for
 * one platform can show that another's cached collateral is outdated. The DCAP library before 0.5.6
 * doesn't check their signatures, so this only ever causes a fetch and never fails a quote.
 */
const newestCrl = new Map<string, number>()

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

/** The time at `at` (RFC 5280, 4.1.2.5) in seconds, and where it ends. Throws when it can't be read. */
function derTime(der: Buffer, at: number): { secs: number; end: number } {
  const { start, end } = derElement(der, at, DER_UTC_TIME, DER_GENERALIZED_TIME)
  let time = der.toString('latin1', start, end)
  // UTCTime has a two-digit year, 1950 to 2049.
  if (der[at] === DER_UTC_TIME) time = `${time < '5' ? '20' : '19'}${time}`
  // Date.parse guesses when a time has another form.
  const secs = /^\d{14}Z$/.test(time) ? Date.parse(time.replace(/(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)/, '$1-$2-$3T$4:$5:')) / 1000 : NaN
  if (!Number.isFinite(secs)) throw new Error('unreadable time')
  return { secs, end }
}

/** Read a CRL (RFC 5280, 5.1). Throws when it can't be read. This doesn't check the CRL. */
function readCrl(crl: number[] | string): Crl {
  const der = typeof crl === 'string' ? Buffer.from(crl, 'hex') : Buffer.from(crl)
  const list = derElement(der, 0, DER_SEQUENCE)
  let at = derElement(der, list.start, DER_SEQUENCE).start
  // The version is optional.
  if (der[at] === DER_INTEGER) at = derElement(der, at, DER_INTEGER).end
  const algorithm = derElement(der, at, DER_SEQUENCE)
  const issuer = derElement(der, algorithm.end, DER_SEQUENCE)
  const thisUpdate = derTime(der, issuer.end)
  return { issuer: der.toString('hex', issuer.start, issuer.end), thisUpdate: thisUpdate.secs, nextUpdate: derTime(der, thisUpdate.end).secs }
}

/** Fetch collateral from the public PCCS, with those of its CRLs that can be read, and note how new they are. */
async function fetchCollateral(dcap: Dcap, quote: Buffer): Promise<{ collateral: QuoteCollateral; crls: Crl[] }> {
  const collateral = await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote)
  const crls = [collateral.pck_crl, collateral.root_ca_crl].flatMap((crl) => {
    try { return [readCrl(crl)] } catch { return [] }
  })
  for (const { issuer, thisUpdate } of crls) newestCrl.set(issuer, Math.max(thisUpdate, newestCrl.get(issuer) ?? thisUpdate))
  return { collateral, crls }
}

/** Whether cached collateral is still in date, and no fetch for any platform has brought a newer CRL. */
function isReusable({ crls, expiresAt, reusableUntilMs }: CacheEntry, now: number): boolean {
  return now < expiresAt && performance.now() < reusableUntilMs
    && crls.every(({ issuer, thisUpdate }) => thisUpdate >= (newestCrl.get(issuer) ?? thisUpdate))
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
function expiryOf({ tcb_info, qe_identity }: QuoteCollateral, crls: Crl[], fetchedAt: number): number {
  if (crls.length < 2) return fetchedAt
  try {
    const nextUpdates = [
      ...[tcb_info, qe_identity].map((json) => Date.parse((JSON.parse(json) as { nextUpdate: string }).nextUpdate) / 1000),
      ...crls.map(({ nextUpdate }) => nextUpdate),
    ]
    return nextUpdates.every(Number.isFinite) ? Math.min(...nextUpdates, fetchedAt + MAX_AGE_SECS) : fetchedAt
  } catch {
    return fetchedAt
  }
}

/**
 * Verify a quote that came without collateral. With `allowCached`, collateral that passed an earlier
 * quote of the same platform is used again. It can only pass a quote: when it doesn't, fresh collateral
 * from the public PCCS decides. The cached one stays for other quotes until that fresh collateral has
 * arrived. `fromCache` says that cached collateral passed the quote.
 */
export async function verifyWithPlatformCollateral(dcap: Dcap, quote: Buffer, allowCached: boolean): Promise<{ verified: VerifiedReport; fromCache: boolean }> {
  const platform = platformOf(dcap, quote)
  if (!platform) return { verified: dcap.verify(quote, (await fetchCollateral(dcap, quote)).collateral, nowSecs()), fromCache: false }
  const cached = cache.get(platform.key)
  const startedAt = nowSecs()
  if (cached && !isReusable(cached, startedAt)) {
    cache.delete(platform.key)
  } else if (cached && allowCached) {
    try {
      // The library checks the quote with the collateral's certificate chain, so it must be this machine's.
      const verified = dcap.verify(quote, { ...structuredClone(cached.collateral), pck_certificate_chain: platform.pckChain } as QuoteCollateral, startedAt)
      if (isTcbAcceptable(verified.status)) {
        store(platform.key, cached)
        return { verified, fromCache: true }
      }
    } catch {
      // The collateral may be outdated for this quote.
    }
  }

  const thisFetch = Symbol()
  newestFetch.set(platform.key, thisFetch)
  try {
    const { collateral, crls } = await fetchCollateral(dcap, quote)
    // Fresh collateral has arrived, so what it was to replace is outdated.
    if (cache.get(platform.key) === cached) cache.delete(platform.key)
    const now = nowSecs()
    let accepted = false
    try {
      const verified = dcap.verify(quote, collateral, now)
      accepted = isTcbAcceptable(verified.status)
      if (accepted && newestFetch.get(platform.key) === thisFetch) {
        const expiresAt = expiryOf(collateral, crls, now)
        const reusableUntilMs = performance.now() + expiresAt * 1000 - Date.now()
        if (now < expiresAt) store(platform.key, { collateral, crls, expiresAt, reusableUntilMs })
      }
      return { verified, fromCache: false }
    } finally {
      if (!accepted) {
        cache.delete(platform.key)
        newestFetch.delete(platform.key)
      }
    }
  } finally {
    if (newestFetch.get(platform.key) === thisFetch) newestFetch.delete(platform.key)
  }
}
