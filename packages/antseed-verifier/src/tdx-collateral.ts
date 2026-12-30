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
/** Far more platform models than there are TDX ones. */
const MAX_PLATFORMS = 32

type CachedPart = CollateralPart & { fetchedAt: number }
type CachedParts = Partial<Record<CollateralPartName, CachedPart>>

/**
 * The newest genuine version of each part, under what Intel issues it for, so that whichever
 * platform brings a newer one, all it applies to use it. The root CRL is for everything, a PCK CRL
 * for the machines of one authority and a QE identity for a TEE type: five entries at most.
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

/** The platform the quote's certificate names, and that certificate's chain. Undefined when the quote doesn't carry one. */
function platformOf(dcap: Dcap, quote: Buffer): (Platform & { pckChain: string }) | undefined {
  try {
    const parsed = dcap.Quote.parse(quote)
    const tee = parsed.header.isSgx() ? 'sgx' : 'tdx'
    const fmspc = Buffer.from(dcap.intel.getFmspc(parsed)).toString('hex')
    const ca = dcap.intel.getCa(parsed)
    return { tee, fmspc, ca, pckChain: Buffer.from(parsed.rawCertChain()).toString('utf8') }
  } catch {
    return undefined
  }
}

/** Where each shared part of this platform's collateral is kept. */
function sharedKeys({ tee, ca }: Platform) {
  return { qeIdentity: `qe:${tee}`, pckCrl: `pck:${ca}`, rootCrl: 'root' }
}

function tcbInfoKey({ tee, fmspc }: Platform): string {
  return `${tee}:${fmspc}`
}

function cachedParts(platform: Platform): CachedParts {
  const keys = sharedKeys(platform)
  const key = tcbInfoKey(platform)
  return {
    tcbInfo: tcbInfos.get(key) ?? unverifiedTcbInfos.get(key),
    qeIdentity: sharedParts.get(keys.qeIdentity),
    pckCrl: sharedParts.get(keys.pckCrl),
    rootCrl: sharedParts.get(keys.rootCrl),
  }
}

/**
 * The newest of each part, cached or just fetched, so an older answer can't bring back a TCB
 * status or a certificate that a newer part took away. A part that stays keeps its age.
 */
function newestParts(cached: CachedParts, fetched: ReturnType<typeof authenticParts>, now: number): CachedParts {
  const newest: CachedParts = {}
  for (const name of COLLATERAL_PARTS) {
    const kept = cached[name]
    const fresh = fetched[name]
    if (kept && now < kept.nextUpdate && (!fresh || kept.issuedAt > fresh.issuedAt)) newest[name] = kept
    else if (fresh) newest[name] = { ...fresh, fetchedAt: now }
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
  for (const [name, key] of Object.entries(sharedKeys(platform))) {
    const part = parts[name as CollateralPartName]
    if (part) sharedParts.set(key, part)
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

/** The collateral fields of the parts, as a copy: a caller may change the collateral it gets. */
function fieldsOf(parts: CachedParts): Partial<QuoteCollateral> {
  return structuredClone(Object.assign({}, ...COLLATERAL_PARTS.map((name) => parts[name]?.fields)) as Partial<QuoteCollateral>)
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
 * doesn't, a refresh decides, with the newest of each part. The cache takes only parts that Intel
 * signed, whatever becomes of the quote.
 */
export async function verifyWithPlatformCollateral(
  dcap: Dcap,
  quote: Buffer,
): Promise<{ verified: VerifiedReport; collateral: QuoteCollateral; verifiedAt: number }> {
  const platform = platformOf(dcap, quote)
  const cached = platform && cachedParts(platform)
  const now = nowSecs()
  if (cached && isReusable(platform, cached, now)) {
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
  // check may have brought newer parts meanwhile.
  const verifiedAt = nowSecs()
  if (!platform) return { verified: dcap.verify(quote, fetched, verifiedAt), collateral: fetched, verifiedAt }

  const parts = newestParts(cachedParts(platform), authenticParts(fetched, platform, dcap.constants.TRUSTED_ROOT_CA_DER, verifiedAt), verifiedAt)
  remember(platform, parts)
  const collateral = { ...fetched, ...fieldsOf(parts) }
  const verified = dcap.verify(quote, collateral, verifiedAt)
  admit(platform)
  return { verified, collateral, verifiedAt }
}
