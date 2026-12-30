import type { VerifiedReport } from '@phala/dcap-qvl'
import {
  COLLATERAL_PARTS, SHARED_PARTS, authenticParts,
  type CollateralPart, type CollateralPartName, type Platform, type QuoteCollateral, type SharedPartName,
} from './intel-collateral.js'
import { isTcbAcceptable } from './tcb-policy.js'

type Dcap = typeof import('@phala/dcap-qvl')

/**
 * What a TDX quote was verified with. replayTdxVerification repeats that check later: it shows that
 * the verdict was right then, not that the quote is valid now.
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
type ReceivedParts = ReturnType<typeof authenticParts>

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
/** A verified quote, and what it was verified with. */
type CheckedQuote = { verified: VerifiedReport } & TdxVerificationRecord

function hasChain(quote: ReturnType<Dcap['Quote']['parse']>): boolean {
  try {
    return quote.rawCertChain().length > 0
  } catch {
    return false
  }
}

/**
 * The platform a quote's certificate chain names, with that chain. A quote with an encrypted PPID
 * has no chain; then it is the one that came with its collateral. Undefined when there is none.
 */
function platformOf(dcap: Dcap, quote: Buffer, collateralChain?: string | null): QuotePlatform | undefined {
  try {
    const parsed = dcap.Quote.parse(quote)
    // The library reads the platform from the chain, and takes that only from a quote.
    if (collateralChain && !hasChain(parsed)) parsed.rawCertChain = () => Buffer.from(collateralChain)
    return {
      tee: parsed.header.isSgx() ? 'sgx' : 'tdx',
      fmspc: Buffer.from(dcap.intel.getFmspc(parsed)).toString('hex'),
      ca: dcap.intel.getCa(parsed),
      pckChain: Buffer.from(parsed.rawCertChain()).toString('utf8'),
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

function isNewer(part: CollateralPart | undefined, than: CollateralPart | undefined): boolean {
  return part !== undefined && !(than && than.issuedAt >= part.issuedAt)
}

/**
 * The newest of each part, cached or just received, so an older answer can't bring back a TCB
 * status or a certificate that a newer part took away, not even once the newer one has run out:
 * then the part is missing. Only a fetch renews a part's age: a seller may send an older part
 * than the service has.
 */
function newestParts(cached: CachedParts, received: ReceivedParts, now: number, fetched: boolean): CachedParts {
  const newest: CachedParts = {}
  for (const name of COLLATERAL_PARTS) {
    const known = cached[name]
    const part = received[name]
    if (part && !isNewer(known, part)) newest[name] = { ...part, fetchedAt: fetched ? now : (known?.fetchedAt ?? 0) }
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
function collateralFrom(parts: ReceivedParts, { pckChain }: QuotePlatform): QuoteCollateral {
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

const NO_CHAIN = 'no PCK certificate chain came with the quote or its collateral'

/**
 * Verify a quote as of now, with the newest known version of each part. Without collateral from
 * the seller, that is the platform's cached collateral or else fresh collateral from the public
 * PCCS. Cached collateral only ever passes a quote: when it doesn't, a refresh decides. Only parts
 * that Intel signed are used or cached, and they are cached whatever becomes of the quote.
 */
export async function verifyWithPlatformCollateral(dcap: Dcap, quote: Buffer, fromSeller?: unknown): Promise<CheckedQuote> {
  const fetching = fromSeller === undefined
  const named = platformOf(dcap, quote)
  const cached = named && cachedParts(named)
  const now = nowSecs()
  if (fetching && cached && isReusable(named, cached, now)) {
    const collateral = collateralFrom(cached, named)
    try {
      const verified = dcap.verify(quote, collateral, now)
      if (isTcbAcceptable(verified.status)) return { verified, collateral, verifiedAt: now }
    } catch {
      // Not a verdict yet: the collateral may be outdated for this quote, so a refresh decides.
    }
  }
  const received = (fetching ? await dcap.getCollateral(dcap.PHALA_PCCS_URL, quote) : fromSeller ?? {}) as QuoteCollateral
  // Read after the fetch: fresh collateral can be issued later than the check started, and another
  // check may have brought newer parts meanwhile.
  const verifiedAt = nowSecs()
  const platform = platformOf(dcap, quote, received.pck_certificate_chain)
  if (!platform) throw new Error(NO_CHAIN)

  const authentic = authenticParts(received, platform, dcap.constants.TRUSTED_ROOT_CA_DER, verifiedAt)
  const parts = newestParts(cachedParts(platform), authentic, verifiedAt, fetching)
  remember(platform, parts)
  const collateral = collateralFrom(parts, platform)
  const verified = dcap.verify(quote, collateral, verifiedAt)
  admit(platform)
  return { verified, collateral, verifiedAt }
}

/**
 * Verify a quote again, as of now, when a newer version of a part it was verified with is known by
 * now. Undefined when there is none, and the earlier result stands.
 */
export function verifyAgainIfSuperseded(dcap: Dcap, quote: Buffer, record: TdxVerificationRecord): CheckedQuote | undefined {
  const earlier = record.collateral as QuoteCollateral
  const platform = platformOf(dcap, quote, earlier.pck_certificate_chain)
  if (!platform) throw new Error(NO_CHAIN)
  const partsAt = (time: number) => authenticParts(earlier, platform, dcap.constants.TRUSTED_ROOT_CA_DER, time)
  const known = cachedParts(platform)
  const used = partsAt(record.verifiedAt)
  if (!COLLATERAL_PARTS.some((name) => isNewer(known[name], used[name]))) return undefined
  const verifiedAt = nowSecs()
  const collateral = collateralFrom(newestParts(known, partsAt(verifiedAt), verifiedAt, false), platform)
  return { verified: dcap.verify(quote, collateral, verifiedAt), collateral, verifiedAt }
}

/** Repeat an earlier check as of its own time, with only what its record holds. The cache is neither used nor changed. */
export function replayVerification(dcap: Dcap, quote: Buffer, { collateral: recorded, verifiedAt }: TdxVerificationRecord): CheckedQuote {
  const received = (recorded ?? {}) as QuoteCollateral
  const platform = platformOf(dcap, quote, received.pck_certificate_chain)
  if (!platform) throw new Error(NO_CHAIN)
  const collateral = collateralFrom(authenticParts(received, platform, dcap.constants.TRUSTED_ROOT_CA_DER, verifiedAt), platform)
  return { verified: dcap.verify(quote, collateral, verifiedAt), collateral, verifiedAt }
}
