import type { VerifiedReport } from '@phala/dcap-qvl'
import {
  COLLATERAL_PARTS, SHARED_PARTS, authenticParts,
  type CollateralPart, type CollateralPartName, type Platform, type QuoteCollateral, type SharedPartName,
} from './intel-collateral.js'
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
/** Far more platform models than there are TDX ones. */
const MAX_PLATFORMS = 32

type CachedPart = CollateralPart & { fetchedAt: number }
type CachedParts = Partial<Record<CollateralPartName, CachedPart>>

/**
 * The newest genuine version of each part, under what Intel issues it for, so that whichever
 * platform brings a newer one, all it applies to use it. The root CRL is for everything, a PCK CRL
 * for the machines of one authority and a QE identity for a TEE type: five entries at most.
 * A part stays here after its next update: it can't be used then, but nothing older can either.
 */
const sharedParts = new Map<string, CachedPart>()
/** The TCB info of each platform that had a quote verified; the oldest comes first. */
const tcbInfos = new Map<string, CachedPart>()
/**
 * The same for platforms that had none verified yet. It is never used without a fetch, only to
 * recognise an older answer, so quotes that fail can't add a platform or push one out.
 */
const unverifiedTcbInfos = new Map<string, CachedPart>()

const nowSecs = (): number => Math.floor(Date.now() / 1000)

type QuotePlatform = Platform & { pckChain: string }

/**
 * The platform a quote's certificate chain names, with that chain. A quote with an encrypted PPID
 * has no chain; then it is the one fetched for it. Undefined when there is none.
 */
function platformOf(dcap: Dcap, quote: Buffer, fetchedChain?: string | null): QuotePlatform | undefined {
  try {
    const parsed = dcap.Quote.parse(quote)
    // The library reads the platform from the chain, and takes that only from a quote.
    const source = fetchedChain ? { rawCertChain: () => Buffer.from(fetchedChain) } as unknown as typeof parsed : parsed
    return {
      tee: parsed.header.isSgx() ? 'sgx' : 'tdx',
      fmspc: Buffer.from(dcap.intel.getFmspc(source)).toString('hex'),
      ca: dcap.intel.getCa(source),
      pckChain: Buffer.from(source.rawCertChain()).toString('utf8'),
    }
  } catch {
    return undefined
  }
}

/** What Intel issues each shared part for, as its key in the cache. */
const SHARED_PART_KEY: Record<SharedPartName, (platform: Platform) => string> = {
  qeIdentity: ({ tee }) => `qe:${tee}`,
  pckCrl: ({ ca }) => `pck:${ca}`,
  rootCrl: () => 'root',
}

function tcbInfoKey({ tee, fmspc }: Platform): string {
  return `${tee}:${fmspc}`
}

function cachedParts(platform: Platform): CachedParts {
  const key = tcbInfoKey(platform)
  const parts: CachedParts = { tcbInfo: tcbInfos.get(key) ?? unverifiedTcbInfos.get(key) }
  for (const name of SHARED_PARTS) parts[name] = sharedParts.get(SHARED_PART_KEY[name](platform))
  return parts
}

/**
 * The newest of each part, cached or just fetched, so an older answer can't bring back a TCB
 * status or a certificate that a newer part took away, not even once the newer one has run out:
 * then the part is missing. A cached part that stays keeps its age.
 */
function newestParts(cached: CachedParts, fetched: ReturnType<typeof authenticParts>, now: number): CachedParts {
  const newest: CachedParts = {}
  for (const name of COLLATERAL_PARTS) {
    const known = cached[name]
    const fresh = fetched[name]
    if (fresh && !(known && known.issuedAt > fresh.issuedAt)) newest[name] = { ...fresh, fetchedAt: now }
    else if (known && now < known.nextUpdate) newest[name] = known
  }
  return newest
}

function rememberTcbInfo(store: Map<string, CachedPart>, key: string, tcbInfo: CachedPart): void {
  store.delete(key)
  store.set(key, tcbInfo)
  for (const oldest of store.keys()) {
    if (store.size <= MAX_PLATFORMS) break
    store.delete(oldest)
  }
}

/** Keep the newest parts. Every one is Intel's, so this doesn't depend on the quote. */
function remember(platform: Platform, parts: CachedParts): void {
  for (const name of SHARED_PARTS) {
    const part = parts[name]
    if (part) sharedParts.set(SHARED_PART_KEY[name](platform), part)
  }
  const key = tcbInfoKey(platform)
  if (parts.tcbInfo) rememberTcbInfo(tcbInfos.has(key) ? tcbInfos : unverifiedTcbInfos, key, parts.tcbInfo)
}

/** Let this platform's cached collateral be used without a fetch, once one of its quotes verified. */
function admit(platform: Platform): void {
  const key = tcbInfoKey(platform)
  const tcbInfo = unverifiedTcbInfos.get(key)
  if (!tcbInfo) return
  unverifiedTcbInfos.delete(key)
  rememberTcbInfo(tcbInfos, key, tcbInfo)
}

/**
 * The collateral to verify a quote with: these parts, and the certificate chain of its own machine.
 * It is a copy: a caller may change the collateral it gets. Throws when a part is missing, because
 * the DCAP library before 0.5.6 passes a quote whose CRL is unreadable, forged or out of date.
 */
function collateralFrom(parts: CachedParts, { pckChain }: QuotePlatform): QuoteCollateral {
  const missing = COLLATERAL_PARTS.filter((name) => !parts[name])
  if (missing.length > 0) throw new Error(`no current collateral signed by Intel: ${missing.join(', ')}`)
  const fields = Object.assign({}, ...COLLATERAL_PARTS.map((name) => parts[name]?.fields)) as QuoteCollateral
  return { ...structuredClone(fields), pck_certificate_chain: pckChain }
}

/** Whether a platform's collateral can be used without a fetch: a quote verified before, and every part is in date and at most a day old. */
function isReusable(platform: Platform, parts: CachedParts, now: number): boolean {
  return tcbInfos.has(tcbInfoKey(platform)) && COLLATERAL_PARTS.every((name) => {
    const part = parts[name]
    return part !== undefined && now < Math.min(part.nextUpdate, part.fetchedAt + MAX_AGE_SECS)
  })
}

/**
 * Verify a quote that came without collateral, with its platform's cached collateral or else with
 * fresh collateral from the public PCCS. Cached collateral only ever passes a quote: when it
 * doesn't, a refresh decides, with the newest of each part. Only parts that Intel signed are used
 * or cached, and they are cached whatever becomes of the quote.
 */
export async function verifyWithPlatformCollateral(
  dcap: Dcap,
  quote: Buffer,
): Promise<{ verified: VerifiedReport; collateral: QuoteCollateral; verifiedAt: number }> {
  const named = platformOf(dcap, quote)
  const cached = named && cachedParts(named)
  const now = nowSecs()
  if (cached && isReusable(named, cached, now)) {
    const collateral = collateralFrom(cached, named)
    try {
      const verified = dcap.verify(quote, collateral, now)
      if (isTcbAcceptable(verified.status)) return { verified, collateral, verifiedAt: now }
    } catch {
      // Not a verdict yet: the collateral may be outdated for this quote, so a refresh decides.
    }
  }
  const fetched = await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote) as QuoteCollateral
  // Read after the fetch: fresh collateral can be issued later than the check started, and another
  // check may have brought newer parts meanwhile.
  const verifiedAt = nowSecs()
  const platform = named ?? platformOf(dcap, quote, fetched.pck_certificate_chain)
  if (!platform) throw new Error('the quote has no PCK certificate chain, and none was fetched for it')

  const parts = newestParts(cachedParts(platform), authenticParts(fetched, platform, dcap.constants.TRUSTED_ROOT_CA_DER, verifiedAt), verifiedAt)
  remember(platform, parts)
  const collateral = collateralFrom(parts, platform)
  const verified = dcap.verify(quote, collateral, verifiedAt)
  admit(platform)
  return { verified, collateral, verifiedAt }
}
