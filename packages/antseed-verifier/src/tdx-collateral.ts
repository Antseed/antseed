import type { VerifiedReport } from '@phala/dcap-qvl'
import { COLLATERAL_PARTS, authenticParts, type CollateralPart, type CollateralPartName, type Platform, type QuoteCollateral } from './intel-collateral.js'
import { isTcbAcceptable } from './tcb-policy.js'

type Dcap = typeof import('@phala/dcap-qvl')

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

/**
 * Intel may publish a new TCB level or revoke a certificate before the next update, so after this
 * time each check fetches again. A part that is still the newest genuine one stays in use until
 * its next update, also when that fetch brings a part that isn't genuine.
 */
const MAX_AGE_SECS = 24 * 60 * 60
/** One entry per platform model, far more than there are TDX ones. */
const MAX_PLATFORMS = 32

/** The newest known version of each part, and when it was last fetched. */
type PlatformEntry = Partial<Record<CollateralPartName, CollateralPart & { fetchedAt: number }>>

/** Collateral that Intel signed, by platform; the oldest entry comes first. */
const cache = new Map<string, PlatformEntry>()

const nowSecs = (): number => Math.floor(Date.now() / 1000)

/** The platform the quote's certificate names, and that certificate's chain. Undefined when the quote doesn't carry one. */
function platformOf(dcap: Dcap, quote: Buffer): (Platform & { key: string; pckChain: string }) | undefined {
  try {
    const parsed = dcap.Quote.parse(quote)
    const tee = parsed.header.isSgx() ? 'sgx' : 'tdx'
    const fmspc = Buffer.from(dcap.intel.getFmspc(parsed)).toString('hex')
    const ca = dcap.intel.getCa(parsed)
    return { tee, fmspc, ca, key: `${tee}:${fmspc}:${ca}`, pckChain: Buffer.from(parsed.rawCertChain()).toString('utf8') }
  } catch {
    return undefined
  }
}

/**
 * The newest of each part, cached or just fetched, so an older answer can't bring back a TCB
 * status or a certificate that a newer part took away. A part that stays keeps its age.
 */
function newestParts(cached: PlatformEntry, fetched: ReturnType<typeof authenticParts>, now: number): PlatformEntry {
  const newest: PlatformEntry = {}
  for (const name of COLLATERAL_PARTS) {
    const kept = cached[name]
    const fresh = fetched[name]
    if (kept && now < kept.nextUpdate && (!fresh || kept.issuedAt > fresh.issuedAt)) newest[name] = kept
    else if (fresh) newest[name] = { ...fresh, fetchedAt: now }
  }
  return newest
}

/** The collateral fields of an entry, as a copy: a caller may change the collateral it gets. */
function fieldsOf(entry: PlatformEntry): Partial<QuoteCollateral> {
  return structuredClone(Object.assign({}, ...COLLATERAL_PARTS.map((name) => entry[name]?.fields)) as Partial<QuoteCollateral>)
}

/** Whether an entry can be used without a fetch: every part is there, in date and at most a day old. */
function isReusable(entry: PlatformEntry, now: number): boolean {
  return COLLATERAL_PARTS.every((name) => {
    const part = entry[name]
    return part !== undefined && now < Math.min(part.nextUpdate, part.fetchedAt + MAX_AGE_SECS)
  })
}

function remember(key: string, entry: PlatformEntry): void {
  cache.delete(key)
  cache.set(key, entry)
  for (const oldest of cache.keys()) {
    if (cache.size <= MAX_PLATFORMS) break
    cache.delete(oldest)
  }
}

/**
 * Verify a quote that came without collateral, with its platform's cached collateral or else with
 * fresh collateral from the public PCCS. Cached collateral only ever passes a quote: when it
 * doesn't, a refresh decides, with the newest of each part. The cache takes only parts that Intel
 * signed, whatever becomes of the quote, but a new platform only from a quote that verified, so
 * forged quotes can't push others out.
 */
export async function verifyWithPlatformCollateral(
  dcap: Dcap,
  quote: Buffer,
): Promise<{ verified: VerifiedReport; collateral: QuoteCollateral; verifiedAt: number }> {
  const platform = platformOf(dcap, quote)
  const cached = platform && cache.get(platform.key)
  const now = nowSecs()
  if (cached && isReusable(cached, now)) {
    // The parts are the same for every machine of the platform; the certificate chain is this machine's.
    const collateral = { ...fieldsOf(cached), pck_certificate_chain: platform.pckChain } as QuoteCollateral
    try {
      const verified = dcap.verify(quote, collateral, now)
      if (isTcbAcceptable(verified.status)) return { verified, collateral, verifiedAt: now }
    } catch {
      // Not a verdict yet: the collateral may be outdated for this quote, so a refresh decides.
    }
  }
  const fetched = await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote)
  // Read after the fetch: fresh collateral can be issued later than the check started, and another
  // check may have refreshed the entry meanwhile.
  const verifiedAt = nowSecs()
  if (!platform) return { verified: dcap.verify(quote, fetched, verifiedAt), collateral: fetched, verifiedAt }

  const known = cache.get(platform.key)
  const entry = newestParts(known ?? {}, authenticParts(fetched, platform, dcap.constants.TRUSTED_ROOT_CA_DER, verifiedAt), verifiedAt)
  if (known) remember(platform.key, entry)
  const collateral = { ...fetched, ...fieldsOf(entry) }
  const verified = dcap.verify(quote, collateral, verifiedAt)
  if (!known) remember(platform.key, entry)
  return { verified, collateral, verifiedAt }
}
