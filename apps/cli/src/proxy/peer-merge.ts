/** How the buyer proxy merges what discovery and the chain say about a seller into what it knows. */
import {
  ALL_DOMAIN_VERIFICATION_METHODS,
  CHAIN_READ_FIELDS,
  VERDICT_FIELDS,
  applyVerdictReads,
  computeTrustScore,
  domainClaimKey,
  domainVerificationMethods,
  githubClaimKey,
  isAheadOfClock,
  isLiveVerificationRead,
  mergeVerdictReads,
  offersAllOf,
  replacesKnownRead,
  sellerContractKey,
  verdictReadsOf,
  type DomainVerificationMethod,
  type PeerContact,
  type PeerInfo,
  type PeerMetadata,
} from '@antseed/node'

/**
 * Seller-announced catalog fields. Explicit tracking ensures stale catalog
 * (for example after health checks hide all models) is cleared on the next
 * peer refresh.
 */
const PEER_CATALOG_FIELDS = [
  'providerPricing',
  'providerServiceCategories',
  'providerServiceApiProtocols',
  'providerServiceUnitBillingModels',
  'providerServiceCapabilities',
  'providerServiceHealth',
  'providerServicePerformance',
] as const satisfies readonly (keyof PeerInfo)[]
/** Where a seller can be dialed. */
const ENDPOINT_FIELDS = ['publicAddress', 'discoveryAddress'] as const satisfies readonly (keyof PeerInfo)[]
/** What the buyer itself knows of when a seller could be reached. Announcements don't carry it. */
const REACH_FIELDS = ['lastReachedAt', 'endpointReachedAt', 'otherContact', 'retainedAt'] as const satisfies readonly (keyof PeerInfo)[]
/**
 * How long after it was signed a replaced announcement is remembered. Discovery accepts one for 30 minutes, but for as much
 * longer as the clock is set back later. As long as the cache keeps a seller that is not seen.
 */
const PAST_ANNOUNCEMENT_TTL_MS = 2 * 60 * 60_000
/** A wash verdict, which can be read later than the rest of a chain read, with the score it gives. */
const WASH_FIELDS = ['onChainWashFlagged', 'onChainWashShareBps', 'onChainWashFetchedAt', 'onChainReputationScore', 'trust'] as const satisfies readonly (typeof CHAIN_READ_FIELDS)[number][]
/** What the buyer finds out about a seller itself, each with a time of its own, unlike what the seller announces. */
const EVIDENCE_FIELDS = [...CHAIN_READ_FIELDS, ...VERDICT_FIELDS, 'verificationResults'] as const

type VerificationResults = NonNullable<PeerInfo['verificationResults']>
type DomainCheck = VerificationResults['domains'][number]
type DomainAttempt = DomainCheck['attempts'][number]
type IdentityHistory = NonNullable<VerificationResults['identityHistory']>['identities'][number]

function pickFields(peer: PeerInfo, fields: readonly (keyof PeerInfo)[]): Partial<PeerInfo> {
  return Object.fromEntries(fields.filter((field) => field in peer).map((field) => [field, peer[field]]))
}

/**
 * When the last complete chain read of `peer` was made, 0 for a score that carries no time, or null when there was none:
 * a wash verdict alone gives a score too.
 */
function chainReadAt(peer: PeerInfo): number | null {
  return peer.onChainStatsFetchedAt ?? ('onChainReputationScore' in peer && peer.onChainWashFetchedAt === undefined ? 0 : null)
}

/**
 * The times of `peer` that are further ahead of the clock than counts, as 0. What such a read said stays until the next
 * one, but its time must not hold that one back once the clock comes near it. A seller that loses its last sighting or
 * contact this way stays known by `retainedAt`, and one whose announcement does by what it announced.
 */
export function clockErrorsRetired(peer: PeerInfo, now: number): Partial<PeerInfo> {
  const ahead = (['onChainStatsFetchedAt', 'onChainWashFetchedAt', 'lastSeen', 'lastReachedAt', 'endpointReachedAt'] as const).filter((field) => isAheadOfClock(peer[field] ?? 0, now))
  const retired: Partial<PeerInfo> = Object.fromEntries(ahead.map((field) => [field, 0]))
  if (isAheadOfClock(peer.otherContact?.reachedAt ?? 0, now)) retired.otherContact = undefined
  if (isAheadOfClock(lastSignOfLife(peer), now)) retired.retainedAt = now
  const signedAt = peer.metadata?.timestamp ?? 0
  if (peer.metadata && isAheadOfClock(signedAt, now)) {
    retired.metadata = { ...peer.metadata, timestamp: 0 }
    retired.pastAnnouncements = pastAnnouncements([...(peer.pastAnnouncements ?? []), signedAt], now)
  }
  return retired
}

/** Those of the times at which announcements were signed that discovery could accept one from again, also after the clock is set back. */
export function pastAnnouncements(signedAt: readonly number[], now: number): number[] {
  return [...new Set(signedAt)].filter((at) => at > now - PAST_ANNOUNCEMENT_TTL_MS)
}

/** `peer` as reported by the node, without what only the buyer knows and without times ahead of the clock. */
export function reportedPeer(peer: PeerInfo, now: number): PeerInfo {
  const report = { ...peer }
  for (const field of [...REACH_FIELDS, 'pastAnnouncements'] as const) delete report[field]
  return { ...report, ...clockErrorsRetired(report, now) }
}

/** Whether a saved value holds a time further ahead of the clock than counts, at any depth. */
export function hasTimeAheadOfClock(saved: unknown, now: number): boolean {
  if (typeof saved !== 'object' || saved === null) return false
  return Object.entries(saved).some(([key, value]) => typeof value === 'number'
    ? /^lastSeen$|At(Ms)?$/.test(key) && isAheadOfClock(value, now)
    : hasTimeAheadOfClock(value, now))
}

const isContactOf = (peer: PeerInfo, contact: PeerContact): boolean =>
  contact.publicAddress === peer.publicAddress && contact.sellerContract === sellerContractKey(peer.metadata)

/**
 * Record that `peer` answered at `now`. `contact` is where the request went, null when that is not known: by the time the
 * answer comes, discovery can have moved the peer elsewhere, and the answer does not vouch for that endpoint.
 */
export function recordContact(peer: PeerInfo, now: number, contact: PeerContact | null | undefined): void {
  peer.lastReachedAt = now
  if (contact === undefined || (contact && isContactOf(peer, contact))) peer.endpointReachedAt = now
  else if (contact) peer.otherContact = { ...contact, reachedAt: now }
}

/** The last sign that a seller is there, at whichever endpoint: the cache keeps it for a while after that. */
export function lastSignOfLife(peer: PeerInfo): number {
  return Math.max(peer.lastSeen, peer.lastReachedAt ?? 0, peer.retainedAt ?? 0)
}

/** The latest of `items` that is not ahead of the clock: the identity score counts no other. When all are ahead, the latest. */
function latestNow<T>(items: readonly T[], timeOf: (item: T) => number, now: number): T | undefined {
  const past = items.filter((item) => timeOf(item) <= now)
  return (past.length > 0 ? past : items).reduce<T | undefined>((a, b) => a === undefined || timeOf(b) > timeOf(a) ? b : a, undefined)
}

/** The external identities an announcement claims, each with the proof methods it accepts (none for GitHub, which has only one). */
type IdentityClaims = ReadonlyMap<string, readonly DomainVerificationMethod[]>

export function identityClaims(metadata: PeerMetadata | undefined): IdentityClaims {
  return new Map<string, readonly DomainVerificationMethod[]>([
    ...(metadata?.verifications?.github ?? []).map((claim) => [githubClaimKey(claim), []] as const),
    ...(metadata?.verifications?.domains ?? []).map((claim) => [domainClaimKey(claim), domainVerificationMethods(claim)] as const),
  ])
}

function sameClaims(a: IdentityClaims, b: IdentityClaims): boolean {
  return a.size === b.size && [...a].every(([claim, methods]) => b.get(claim)?.join() === methods.join())
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
export const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const listOf = (value: unknown): Array<Record<string, unknown>> => Array.isArray(value) ? value.filter(isRecord) : []

/** The identity claims of a saved announcement that can be read. */
export function parseVerifications(value: unknown): PeerMetadata['verifications'] {
  if (!isRecord(value)) return undefined
  const github = listOf(value.github).filter((claim) => typeof claim.username === 'string' && (claim.repository === undefined || typeof claim.repository === 'string'))
  const domains = listOf(value.domains).filter((claim) => typeof claim.domain === 'string' && (claim.methods === undefined || Array.isArray(claim.methods)))
  return { ...value, ...(value.github === undefined ? {} : { github }), ...(value.domains === undefined ? {} : { domains }) } as PeerMetadata['verifications']
}

/**
 * The proof checks in `value` that can be read, or undefined when there are none. One saved entry that cannot must not
 * cost the others, and a check of another peer says nothing about `peerId`. Neither does one dated further ahead of the
 * clock than counts: it must not hold back the next check. Of a domain, the attempts with a time that counts stay. A list
 * that is not there stays absent: the results then score nothing until the next check of the seller.
 */
export function parseVerificationResults(value: unknown, peerId: string, claims: IdentityClaims, now: number): VerificationResults | undefined {
  if (!isRecord(value)) return undefined
  const isReadTime = (at: unknown): at is number => isTime(at) && !isAheadOfClock(at, now)
  const isCheck = (check: Record<string, unknown>): boolean => check.peerId === peerId && typeof check.verified === 'boolean' && isTime(check.checkedAtMs)
  const github = listOf(value.github).filter((check) => typeof check.username === 'string' && (check.repository === undefined || typeof check.repository === 'string') && isCheck(check) && isReadTime(check.checkedAtMs)) as unknown as VerificationResults['github']
  const isMethod = (method: unknown): boolean => ALL_DOMAIN_VERIFICATION_METHODS.includes(method as DomainVerificationMethod)
  const saved = listOf(value.domains).filter((check) => typeof check.domain === 'string' && (check.method === undefined || isMethod(check.method)) && isCheck(check))
    .map((check) => ({ ...check, attempts: listOf(check.attempts).filter((attempt) => isMethod(attempt.method) && typeof attempt.verified === 'boolean'
      && (attempt.checkedAtMs === undefined || isTime(attempt.checkedAtMs))) })) as unknown as VerificationResults['domains']
  const domains = saved.flatMap((check) => [check, ...domainAttempts(check)].every(({ checkedAtMs }) => isReadTime(checkedAtMs)) ? check
    : mergeDomainChecks(undefined, check, claims.get(domainClaimKey(check)) ?? ALL_DOMAIN_VERIFICATION_METHODS, now) ?? [])
  const checks = [...github, ...domains]
  if (checks.length === 0) return undefined
  // What was dropped can have been the only proof of a claim.
  const proven = new Set([...github.filter((check) => check.verified).map(githubClaimKey), ...domains.filter((check) => check.verified).map(domainClaimKey)])
  const { identityHistory: history, github: _github, domains: _domains, ...results } = value
  const identities = isRecord(history) ? listOf(history.identities).filter((entry) => typeof entry.kind === 'string' && typeof entry.claim === 'string' && isReadTime(entry.fetchedAtMs)
    && (entry.identityId === undefined || typeof entry.identityId === 'string') && (entry.createdAtMs === undefined || isTime(entry.createdAtMs))) : []
  return {
    ...results,
    verified: value.verified === true && checks.every((check) => check.verified) && [...claims.keys()].every((claim) => proven.has(claim)),
    checkedAtMs: isReadTime(value.checkedAtMs) ? value.checkedAtMs : Math.max(...checks.map((check) => check.checkedAtMs)),
    ...(Array.isArray(value.github) ? { github } : {}),
    ...(Array.isArray(value.domains) ? { domains } : {}),
    ...(isRecord(history) ? { identityHistory: { ...history, identities } as unknown as VerificationResults['identityHistory'] } : {}),
  } as VerificationResults
}

/** What `check` found with each method, and when. */
function domainAttempts(check: DomainCheck): Array<DomainAttempt & { checkedAtMs: number }> {
  const attempts: DomainAttempt[] = check.attempts.length > 0 ? check.attempts : (check.method ? [{ method: check.method, verified: check.verified }] : [])
  return attempts.map((attempt) => ({ ...attempt, checkedAtMs: attempt.checkedAtMs ?? check.checkedAtMs }))
}

/**
 * Two checks of one domain as one, for a claim that accepts `methods`: the latest attempt of each method counts, whichever
 * check made it. The domain is proven while the latest attempt of an accepted method is a success, and the result has the
 * time of that proof. Attempts of other methods are kept, so that an older one cannot come back once the claim accepts them.
 */
function mergeDomainChecks(known: DomainCheck | undefined, reported: DomainCheck, methods: readonly DomainVerificationMethod[], now: number): DomainCheck | undefined {
  const latest = new Map<DomainVerificationMethod, DomainAttempt & { checkedAtMs: number }>()
  for (const attempt of [known, reported].flatMap((check) => check ? domainAttempts(check) : [])) {
    if (replacesKnownRead(attempt.checkedAtMs, latest.get(attempt.method)?.checkedAtMs, now)) latest.set(attempt.method, attempt)
  }
  // In the order of the node's own checks, whichever attempt came first.
  const attempts = ALL_DOMAIN_VERIFICATION_METHODS.flatMap((method) => latest.get(method) ?? [])
  if (attempts.length === 0) return undefined
  const accepted = attempts.filter((attempt) => methods.includes(attempt.method))
  const proof = latestNow(accepted.filter((attempt) => attempt.verified), (attempt) => attempt.checkedAtMs, now)
  const { checkedAtMs } = proof ?? (accepted.length > 0 ? accepted : attempts).reduce((a, b) => b.checkedAtMs > a.checkedAtMs ? b : a)
  return {
    domain: reported.domain,
    peerId: reported.peerId,
    verified: proof !== undefined,
    ...(proof ? { method: proof.method } : {}),
    checkedAtMs,
    attempts: attempts.map(({ checkedAtMs: at, ...attempt }) => at === checkedAtMs ? attempt : { ...attempt, checkedAtMs: at }),
  }
}

/**
 * The latest proof check of each of `claims`, from what is known and a new report, or undefined when there is none.
 * Claim by claim: a check started for other claims still says something about those it has in common with them.
 */
function mergeResults(peerId: string, known: VerificationResults | undefined, reported: VerificationResults | undefined, claims: IdentityClaims, now: number): VerificationResults | undefined {
  // Results saved by an older version can lack one of the lists.
  const sources = [known, reported].flatMap((results) => parseVerificationResults(results, peerId, claims, now) ?? [])
  const githubByClaim = new Map<string, VerificationResults['github'][number]>()
  for (const check of sources.flatMap((results) => results.github ?? [])) {
    const key = githubClaimKey(check)
    if (claims.has(key) && replacesKnownRead(check.checkedAtMs, githubByClaim.get(key)?.checkedAtMs, now)) githubByClaim.set(key, check)
  }
  const domainByClaim = new Map<string, DomainCheck>()
  for (const check of sources.flatMap((results) => results.domains ?? [])) {
    const key = domainClaimKey(check)
    const methods = claims.get(key)
    const merged = methods && mergeDomainChecks(domainByClaim.get(key), check, methods, now)
    if (merged) domainByClaim.set(key, merged)
  }
  const github = [...githubByClaim.values()]
  const domains = [...domainByClaim.values()]
  const checks = [...github, ...domains]
  if (checks.length === 0) return undefined

  // The public history of an account comes from the report that brought its check. That of a domain is the same whichever
  // method proved it: the one found last counts.
  const domainHistories = new Map<string, IdentityHistory>()
  for (const history of sources.flatMap((results) => results.identityHistory?.identities ?? [])) {
    const key = `${history.kind}:${history.claim}`
    if (!domainByClaim.has(key)) continue
    const latest = domainHistories.get(key)
    domainHistories.set(key, latest ? latestNow([latest, history], (entry) => entry.fetchedAtMs, now)! : history)
  }
  const histories = new Map<string, IdentityHistory>()
  let version: NonNullable<VerificationResults['identityHistory']>['version'] | undefined
  for (const results of sources) {
    version = results.identityHistory?.version ?? version
    for (const history of results.identityHistory?.identities ?? []) {
      const key = `${history.kind}:${history.claim}`
      const counts = history.kind === 'github'
        ? github.some((check) => check.username.toLowerCase() === history.claim && results.github?.includes(check))
        : history === domainHistories.get(key)
      if (counts) histories.set(key, history)
    }
  }
  return {
    verified: checks.length === claims.size && checks.every((check) => check.verified),
    checkedAtMs: latestNow(checks.map((check) => check.checkedAtMs), (at) => at, now)!,
    domains,
    github,
    ...(version === undefined ? {} : { identityHistory: { version, identities: [...histories.values()] } }),
  }
}

/**
 * Bring the verdicts of `merged` up to date: those known for `prev`, with those of `report`. A report can end after the
 * seller moved on from the agent id it was made for: its verdicts still belong to that one, as if it had ended before.
 */
function mergeVerdicts(merged: PeerInfo, prev: PeerInfo, report: PeerInfo, now: number): void {
  let reads = verdictReadsOf(prev)
  for (const read of verdictReadsOf(report)) {
    // Verdicts on a report without an agent id are left over from the agent it had before: they count only when that read is not known.
    if (read.agentId === 0 && reads.some((entry) => replacesKnownRead(entry.fetchedAt, read.fetchedAt, now))) continue
    const known = reads.find((entry) => entry.agentId === read.agentId)
    reads = [mergeVerdictReads(known, read, now) ?? read, ...reads.filter((entry) => entry !== known)]
  }
  applyVerdictReads(merged, reads, now)
}

/** `peer` with the score its parts give at `now`. */
function rescored(peer: PeerInfo, now: number): PeerInfo {
  // Unscored until the chain has answered: identity points alone would be too low. A score saved without its parts stays as it is.
  const bareScore = peer.onChainReputationScore !== undefined && !peer.trust
  const chainAnswered = chainReadAt(peer) !== null || peer.onChainWashFetchedAt !== undefined
  if (!chainAnswered || bareScore) return peer
  const trust = computeTrustScore(peer, now) ?? undefined
  return { ...peer, trust, onChainReputationScore: trust?.score }
}

/**
 * A cached `peer` as its verdicts count at `now`. Verdicts expire one by one while the peer carries one time for all
 * of them, and its score still holds the multiplier of the time it was computed.
 */
export function withLiveVerdicts(peer: PeerInfo, now: number): PeerInfo {
  return hasExpiredVerdict(peer, now) ? withCountingVerdicts(peer, now) : peer
}

/** Whether anything `peer` carries of its verdicts expired by `now`. Runs for every seller on every read of the list. */
function hasExpiredVerdict(peer: PeerInfo, now: number): boolean {
  const expired = (fetchedAt: number | undefined): boolean => fetchedAt !== undefined && !isLiveVerificationRead(fetchedAt, now)
  if (!peer.onChainAgentVerdicts) return expired(peer.onChainVerificationFetchedAt)
  for (const read of peer.onChainAgentVerdicts) {
    if (expired(read.fetchedAt) || expired(read.multiplierFetchedAt)) return true
    for (const check of read.services) if (expired(check.fetchedAt)) return true
  }
  return false
}

/** `peer` with the verdicts that count at `now`, and the score they give. */
export function withCountingVerdicts(peer: PeerInfo, now: number): PeerInfo {
  const current = { ...peer }
  applyVerdictReads(current, verdictReadsOf(peer), now)
  return rescored(current, now)
}

/** `prev` with what `peer`, a newer or an unsigned report of the same seller, announces. The buyer's own evidence stays that of `prev`. */
function mergeAnnouncement(prev: PeerInfo, peer: PeerInfo): PeerInfo {
  const announced = peer.metadata
  const update: Partial<PeerInfo> = { ...peer }
  for (const field of EVIDENCE_FIELDS) delete update[field]
  const merged: PeerInfo = { ...prev, ...update }
  // The seller's announced catalog comes only from this scan: a seller
  // that stopped advertising a service (for example after failed health
  // checks) leaves these fields out, and the cached copy must not survive.
  for (const field of PEER_CATALOG_FIELDS) {
    if (peer[field] === undefined) delete merged[field]
  }
  // Fresh observations are authoritative for discoveryAddress so a retired fallback endpoint is cleared.
  if (peer.discoveryAddress === undefined) delete merged.discoveryAddress
  if (announced || prev.metadata) merged.metadata = { ...(prev.metadata ?? {}), ...(announced ?? {}) } as PeerMetadata
  // A new announcement without a seller contract retires the old one: payments must not go through it.
  if (announced && !announced.sellerContract) delete merged.metadata?.sellerContract
  // The same for identity claims.
  if (announced && !announced.verifications) delete merged.metadata?.verifications
  return merged
}

/** When the seller was last seen or reached at the endpoint `peer` has. */
function endpointConfirmedAt(peer: PeerInfo): number {
  return Math.max(peer.lastSeen, peer.endpointReachedAt ?? 0)
}

/**
 * Set where to dial `merged`, with the time it was seen there. A seller can run at several endpoints that serve
 * announcements of different age, and be reachable only at the one with the older: what it signed last counts, but it is
 * dialed where it was seen or reached last. An endpoint of another seller contract is not one for the contract paid now,
 * and one that never announced all the newest announcement offers is not one for that catalog.
 */
function mergeEndpoint(merged: PeerInfo, prev: PeerInfo, peer: PeerInfo, outdated: boolean): void {
  const sameContract = !peer.metadata || sellerContractKey(peer.metadata) === sellerContractKey(prev.metadata)
  // At one address only a later sighting tells more: a contact there says nothing about its fallback.
  const confirmedAt = peer.publicAddress === prev.publicAddress ? prev.lastSeen : endpointConfirmedAt(prev)
  const isSameEndpoint = ENDPOINT_FIELDS.every((field) => peer[field] === prev[field])
  const moves = outdated
    ? sameContract && peer.publicAddress !== undefined && peer.lastSeen > confirmedAt && (isSameEndpoint || offersAllOf(peer, prev))
    : !sameContract || prev.publicAddress === undefined || peer.lastSeen >= confirmedAt
      || (peer.metadata !== undefined && peer.publicAddress !== undefined && !isSameEndpoint && !offersAllOf(prev, peer))
  // A report that is not outdated has set its endpoint already.
  if (outdated || !moves) {
    for (const field of ENDPOINT_FIELDS) delete merged[field]
    Object.assign(merged, pickFields(moves ? peer : prev, ENDPOINT_FIELDS))
  }
  merged.lastSeen = (moves ? peer : prev).lastSeen
  const left = { publicAddress: prev.publicAddress, sellerContract: sellerContractKey(prev.metadata), reachedAt: prev.endpointReachedAt ?? 0 }
  if (isContactOf(merged, left)) return
  // The contacts stay with the endpoints they were made at.
  const contacts = [left, ...(prev.otherContact ? [prev.otherContact] : [])].filter((contact) => contact.reachedAt > 0)
  const here = contacts.find((contact) => isContactOf(merged, contact))
  const [other] = contacts.filter((contact) => contact !== here).sort((a, b) => b.reachedAt - a.reachedAt)
  delete merged.endpointReachedAt
  delete merged.otherContact
  if (here) merged.endpointReachedAt = here.reachedAt
  if (other) merged.otherContact = other
}

/**
 * Merge what the node reports about a seller into what the buyer knows about it. A report can bring together parts of
 * different age (a slow identity check reports the peer it started with), so each part is ordered by its own time:
 * the announcement by when it was signed, the endpoint by when the seller was seen there, chain reads and proof
 * checks by when they were made. The score follows from the merged parts.
 */
export function mergePeer(known: PeerInfo, report: PeerInfo, now: number): PeerInfo {
  const prev = { ...known, ...clockErrorsRetired(known, now) }
  const peer = reportedPeer(report, now)
  const announced = peer.metadata
  const knownFrom = prev.metadata?.timestamp ?? 0
  const signedAt = report.metadata?.timestamp ?? 0
  // Accepted before the clock was set back and reported only now: it says nothing about the seller.
  const isClockError = isAheadOfClock(signedAt, now)
  // Two announcements can have one time and differ in all else, so then the one that was seen before does not count. One
  // that was replaced stays so, also when the clock was set back and the time of the one that replaced it is gone.
  const outdated = announced !== undefined && (isClockError || signedAt < knownFrom || prev.pastAnnouncements?.includes(signedAt) === true
    || (signedAt === knownFrom && peer.lastSeen < endpointConfirmedAt(prev)))
  const merged = outdated ? { ...prev } : mergeAnnouncement(prev, peer)
  if (!isClockError) mergeEndpoint(merged, prev, peer, outdated)
  const replaced = announced && signedAt !== knownFrom ? [outdated ? signedAt : knownFrom] : []
  const past = pastAnnouncements([...(prev.pastAnnouncements ?? []), ...replaced], now)
  if (past.length > 0) merged.pastAnnouncements = past
  else delete merged.pastAnnouncements

  // A chain read counts only for the address the seller is paid at now.
  const contract = sellerContractKey(merged.metadata)
  const contractChanged = contract !== sellerContractKey(prev.metadata)
  const readForAddress = !announced || sellerContractKey(announced) === contract
  if (contractChanged) for (const field of CHAIN_READ_FIELDS) delete merged[field]
  if (readForAddress && replacesKnownRead(chainReadAt(peer), chainReadAt(merged), now)) {
    delete merged.onChainWashFetchedAt
    Object.assign(merged, pickFields(peer, CHAIN_READ_FIELDS))
    // A score comes with its own parts, never with those of the one before.
    if (!('trust' in peer)) delete merged.trust
  } else if (!outdated && merged.onChainStatsFetchedAt === undefined) {
    // Without a chain read these two hold what the seller says about itself.
    Object.assign(merged, pickFields(peer, ['onChainChannelCount', 'onChainGhostCount']))
  }
  // A read that failed otherwise can still have confirmed a wash verdict. It counts until a later complete read.
  for (const source of [...(contractChanged ? [] : [prev]), ...(readForAddress ? [peer] : [])]) {
    const knownAt = merged.onChainWashFetchedAt ?? merged.onChainStatsFetchedAt
    // Of two reads with one time the report is the later one.
    if (!replacesKnownRead(source.onChainWashFetchedAt, knownAt, now) || (source === prev && source.onChainWashFetchedAt === knownAt)) continue
    delete merged.onChainWashShareBps
    Object.assign(merged, pickFields(source, WASH_FIELDS))
  }

  mergeVerdicts(merged, prev, peer, now)

  const claims = identityClaims(merged.metadata)
  const results = peer.verificationResults
  if (!announced && claims.size === 0) {
    // Nothing says which claims the seller makes: the later check counts as a whole.
    if (replacesKnownRead(results?.checkedAtMs, prev.verificationResults?.checkedAtMs, now)) merged.verificationResults = results
  } else {
    const isUnchanged = !results && claims.size > 0 && sameClaims(claims, identityClaims(prev.metadata))
    const latest = isUnchanged ? parseVerificationResults(prev.verificationResults, merged.peerId, claims, now)
      : mergeResults(merged.peerId, prev.verificationResults, results, claims, now)
    if (latest) merged.verificationResults = latest
    else delete merged.verificationResults
  }

  return rescored(merged, now)
}
