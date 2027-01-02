import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ANTSEED_TEE_ATTESTATION_HEADER, TEE_ATTESTATION_MISMATCH_CODE, type PeerInfo } from '@antseed/node'
import {
  isAttestationNonce,
  isFreshSellerNodeEvidence,
  parseAttestationRound,
  TEE_VERIFIER_ID,
  teeControlFileName,
  type TeeEvidence,
  type TeeSnapshot,
} from '@antseed/node/tee-status'
import { parseVerifierCapabilities } from '@antseed/node/verifier-capabilities'
import { findExactAdvertisedServiceOffer, resolvePinnedChatRoute } from '../proxy/routing.js'
import type { VerifierModelPricingConfig } from './config-schema.js'
import { judgeTeeReference, type AttestedUpstream, type TeeReferenceRequirement } from './tee-reference-rules.js'
import { asError, listeningPort, sleep, untilAborted } from './utils.js'

/**
 * A model audit's reference on an attested TEE seller: its measured config proves which upstream answers and as
 * which model. The audit judges the seller's attestation round before it asks
 * (`attestReference`), and the round that covers each answer again by the same rule (`judgeTeeReference`). The buyer proxy
 * judges no upstream: it asks only on the round the audit approved, and names the one of an answer and the protocol the seller was asked in.
 */

const CONTROL_TIMEOUT_MS = 40_000
/** The most the check before the first question may take, whoever still waits for it, and the most a search for a seller may, however many it checks. */
const PREFLIGHT_TIMEOUT_MS = 90_000
/** What a search gives each seller's check at least, while it has that long left: ones that never answer must not use up the time of those after them. */
const SELLER_CHECK_TIMEOUT_MS = 20_000
/** How long a seller that failed is asked only after the others. */
const FAILED_LAST_MS = 30 * 60_000
/** How long questions rest on one check. */
const READY_FOR_MS = 60_000
/** The buyer starts at most one check a second. */
const CHECK_INTERVAL_MS = 1_100

export interface TeeReferenceRoute extends TeeReferenceRequirement {
  /** The buyer proxy's API, `http://127.0.0.1:<port>/v1`. */
  baseUrl: string
  peerId: string
  /** The service asked for. */
  service: string
  /** Data directory of the buyer: it holds the proxy's control token. */
  dataDir: string
}

/** Any seller may answer that is attested to serve the model from a trusted upstream, for at most this price. */
export interface TeeReferenceSearch extends Omit<TeeReferenceRoute, 'peerId'> {
  maxPrice: VerifierModelPricingConfig
}

/**
 * The seller cannot be this reference, or, when `retryable`, its attestation could not be read this time. `refused` when
 * the round of an answer was read and disqualifies the seller.
 */
export class TeeReferenceError extends Error {
  override name = 'TeeReferenceError'
  readonly retryable: boolean
  readonly refused: boolean

  constructor(message: string, { retryable = false, refused = false }: { retryable?: boolean; refused?: boolean } = {}) {
    super(message)
    this.retryable = retryable
    this.refused = refused
  }
}

/**
 * An answer came, and was paid, but its attestation is not proven: it does not count, and asking again would pay twice.
 * `retryable` once a seller that was `refused` has been dropped: the question may go to another one.
 */
export class UnprovenAnswerError extends TeeReferenceError {
  override name = 'UnprovenAnswerError'
  /** What the answer used, once read from it. */
  usage?: { inputTokens: number; outputTokens: number; charged?: VerifierModelPricingConfig & { costUsdMicros?: string } }
}

/** An attestation round that qualifies its seller, and the upstream it proves. */
interface ApprovedRound { nonce: string; upstream: AttestedUpstream }

interface Gate {
  /** The rounds that passed `judgeTeeReference`, by nonce, with the protocol each is attested for. */
  accepted: Map<string, string>
  /** Rounds, by nonce, whose answers cannot count although they passed, and why: shared by every upstream asked of the seller. */
  misasked: Map<string, string>
  /** The check before the first request, shared by its callers; cleared when a round is refused, so nothing more is asked on an old pass. */
  ready: Promise<ApprovedRound> | null
  /** When `ready` was started (`performance.now()`). */
  readyAt: number
}
const gates = new Map<string, Gate>()
const misaskedRounds = new Map<string, Gate['misasked']>()

/** The entry of `key` in `map`, made when there is none. */
function entryOf<T>(map: Map<string, T>, key: string, make: () => T): T {
  const entry = map.get(key) ?? make()
  map.set(key, entry)
  return entry
}

/** What everything kept here is kept by: the service asked for as a model, through one buyer. `more`: what else tells entries of a map apart. */
function referenceKey({ baseUrl, service, upstreamModel, dataDir }: Omit<TeeReferenceRoute, 'peerId'>, ...more: unknown[]): string {
  return JSON.stringify([baseUrl, service, upstreamModel, dataDir, ...more])
}

function gateOf(route: TeeReferenceRoute): Gate {
  return entryOf(gates, referenceKey(route, route.peerId, route.upstream ?? null), () => ({
    accepted: new Map(), misasked: entryOf(misaskedRounds, referenceKey(route, route.peerId), () => new Map()), ready: null, readyAt: 0,
  }))
}

/**
 * Resolves, with the attestation round that does, once the seller qualifies as this reference: no question is asked before
 * that. Callers share one check for `READY_FOR_MS`: the buyer proxy sends no question on another round (`isOtherRound`). `signal` ends only this caller's wait, and the check goes on for the others.
 */
export async function attestReference(route: TeeReferenceRoute, fetchFn: typeof fetch, signal?: AbortSignal): Promise<ApprovedRound> {
  const gate = gateOf(route)
  if (!gate.ready || performance.now() - gate.readyAt >= READY_FOR_MS) {
    gate.readyAt = performance.now()
    const ready = currentRound(route, fetchFn)
    gate.ready = ready
    ready.catch(() => { if (gate.ready === ready) gate.ready = null })
  }
  return untilAborted(gate.ready, signal, 'the wait for the reference seller\'s attestation was cancelled')
}

/** The upstream the seller is attested to use as this reference now, never from an earlier check of this process. `signal`: when to give up, by default after `PREFLIGHT_TIMEOUT_MS`. */
export async function currentAttestedUpstream(route: TeeReferenceRoute, fetchFn: typeof fetch, signal?: AbortSignal): Promise<AttestedUpstream> {
  return (await currentRound(route, fetchFn, signal)).upstream
}

async function currentRound(route: TeeReferenceRoute, fetchFn: typeof fetch, signal: AbortSignal = AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS)): Promise<ApprovedRound> {
  const known = await readEvidence(route, fetchFn, signal)
  if (isFreshSellerNodeEvidence(known)) return accept(route, gateOf(route), known)
  await checkSeller(route, fetchFn, signal)
  const checked = await readEvidence(route, fetchFn, signal)
  if (checked?.sellerNodeVerified && !isFreshSellerNodeEvidence(checked)) {
    throw new TeeReferenceError(`Antseed peer ${route.peerId} cannot be the reference: its attestation has expired`, { retryable: true })
  }
  return accept(route, gateOf(route), checked)
}

/** What the buyer proxy says of an answer: the attestation round of its connection, and the protocol the seller was asked in. */
export interface AnswerCover { nonce: string | null; protocol: string | null }

/**
 * Judges the round the buyer proxy names for the connection of an answer: each new round may bring another config. `protocol` is the one the proxy says it asked the seller in: another API could reach another upstream.
 */
export async function assertAttestedAnswer(route: TeeReferenceRoute, { nonce, protocol }: AnswerCover, fetchFn: typeof fetch, signal?: AbortSignal): Promise<string> {
  const gate = gateOf(route)
  if (!isAttestationNonce(nonce)) {
    const reason = 'the buyer proxy did not name the attestation of its answer; update the buyer and its TEE verifier'
    // Which round covered it is unknown, so none seen so far counts any more: the seller is asked again only on a new one.
    for (const known of gate.accepted.keys()) gate.misasked.set(known, reason)
    gate.accepted.clear()
    refuse(route, gate, reason)
  }
  // Another answer on this round may have been refused since it passed.
  const misasked = gate.misasked.get(nonce)
  if (misasked) refuse(route, gate, misasked)
  if (gate.accepted.get(nonce) === protocol) return nonce
  const evidence = await readEvidence(route, fetchFn, signal, nonce)
  if (evidence?.attestation?.nonce !== nonce) {
    gate.ready = null
    throw new TeeReferenceError('the buyer proxy no longer has the attestation of a reference answer', { retryable: true })
  }
  const { upstream: attested } = accept(route, gate, evidence)
  if (attested.protocol !== protocol) {
    const reason = `it is attested for ${attested.protocol}, but was asked in ${protocol ?? 'an unknown protocol'}`
    gate.misasked.set(nonce, reason)
    gate.accepted.delete(nonce)
    refuse(route, gate, reason)
  }
  return nonce
}

/** `assertAttestedAnswer` for an answer that was received, and so paid: the question is not asked again when it fails. */
export async function assertPaidAnswer(route: TeeReferenceRoute, cover: AnswerCover, fetchFn: typeof fetch, signal?: AbortSignal): Promise<string> {
  try {
    return await assertAttestedAnswer(route, cover, fetchFn, signal)
  } catch (error) {
    // The questions still waiting are not sent, and paid, before the attestation can be read again.
    recheckReference(route)
    throw new UnprovenAnswerError(`an answer was received but its attestation is not proven: ${asError(error).message}`,
      { refused: error instanceof TeeReferenceError && error.refused })
  }
}

/** Whether the buyer proxy sent the seller nothing because another round than the approved one covers the connection now. */
export async function isOtherRound(response: Response): Promise<boolean> {
  return response.status === 403 && !response.headers.has(ANTSEED_TEE_ATTESTATION_HEADER) && (await response.clone().text()).includes(`"${TEE_ATTESTATION_MISMATCH_CODE}"`)
}

/** The next question checks the seller's attestation again first. */
export function recheckReference(route: TeeReferenceRoute): void {
  gateOf(route).ready = null
}

function accept(route: TeeReferenceRoute, gate: Gate, evidence: TeeEvidence | undefined): ApprovedRound {
  const round = parseAttestationRound(evidence?.attestation)
  const judged = judgeTeeReference(evidence, round, route)
  const misasked = round && gate.misasked.get(round.nonce)
  if (typeof judged === 'string' || !round || misasked) {
    return refuse(route, gate, misasked ?? String(judged), evidence?.unavailable === true || evidence?.checking === true)
  }
  gate.accepted.set(round.nonce, judged.protocol)
  return { nonce: round.nonce, upstream: judged }
}

function refuse(route: TeeReferenceRoute, gate: Gate, reason: string, retryable = false): never {
  gate.ready = null
  throw new TeeReferenceError(`Antseed peer ${route.peerId} cannot be the reference: ${reason}`, { retryable, refused: !retryable })
}

/** The search that found the seller in use, or still looks for one, shared by its callers. */
const choices = new Map<string, Promise<TeeReferenceRoute>>()
/**
 * When each seller last failed as a model's reference (`performance.now()`): for a while it is tried only after the others.
 * Shared by every upstream and price: a new bank, which looks on any upstream, must not start on the seller that just failed.
 */
const failures = new Map<string, Map<string, number>>()
/**
 * When each seller last failed the check before it is chosen: it is tried only after the others too. By upstream, because one
 * that is refused for a bank's upstream may be right for another bank. No failure of a question (`hasOtherTeeSeller`).
 */
const failedChecks = new Map<string, Map<string, number>>()

const choiceKey = (search: TeeReferenceSearch): string => referenceKey(search, search.upstream ?? null, search.maxPrice)
const failuresOf = (search: TeeReferenceSearch): Map<string, number> => entryOf(failures, referenceKey(search), () => new Map())
const failedChecksOf = (search: TeeReferenceSearch): Map<string, number> =>
  entryOf(failedChecks, referenceKey(search, search.upstream ?? null), () => new Map())

/**
 * A seller that qualifies as this reference: which one does not matter, only the upstream it is attested to ask. One
 * seller answers until it fails (`dropTeeSeller`), or until `again` asks for a new search: sellers and prices change.
 * `signal` ends only this caller's wait.
 */
export async function findTeeSeller(search: TeeReferenceSearch, fetchFn: typeof fetch, signal?: AbortSignal, again = false): Promise<TeeReferenceRoute> {
  const key = choiceKey(search)
  let choice = again ? undefined : choices.get(key)
  if (!choice) {
    const started = searchTeeSeller(search, fetchFn)
    choices.set(key, started)
    started.catch(() => { if (choices.get(key) === started) choices.delete(key) })
    choice = started
  }
  return untilAborted(choice, signal, 'the search for an attested reference seller was cancelled')
}

/** The next question looks for another seller than `seller`, which could not answer. */
export function dropTeeSeller(search: TeeReferenceSearch, seller: TeeReferenceRoute): void {
  failuresOf(search).set(seller.peerId, performance.now())
  choices.delete(choiceKey(search))
}

/** Whether a seller qualifies now that has not failed lately. */
export async function hasOtherTeeSeller(search: TeeReferenceSearch, fetchFn: typeof fetch): Promise<boolean> {
  try {
    return !failedLately(failuresOf(search), (await findTeeSeller(search, fetchFn)).peerId)
  } catch {
    return false
  }
}

/** When the seller failed within the last `FAILED_LAST_MS`, else 0. */
function failedLately(failed: Map<string, number>, peerId: string): number {
  const at = failed.get(peerId) ?? -Infinity
  return performance.now() - at < FAILED_LAST_MS ? at : 0
}

async function searchTeeSeller(search: TeeReferenceSearch, fetchFn: typeof fetch): Promise<TeeReferenceRoute> {
  const { maxPrice, ...wanted } = search
  // For all sellers together: ones that never answer must not add up.
  const limit = AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS)
  const endsAt = performance.now() + PREFLIGHT_TIMEOUT_MS
  const unchecked = failedChecksOf(search)
  const failed = failuresOf(search)
  const sellers = (await teeSellers(search, fetchFn, limit))
    .map((seller) => ({ ...seller, failedAt: Math.max(failedLately(failed, seller.peerId), failedLately(unchecked, seller.peerId)) }))
    .sort((left, right) => left.failedAt - right.failedAt || left.price - right.price || (left.peerId < right.peerId ? -1 : 1))
  const refused: string[] = []
  let retryable = sellers.length === 0
  for (const [index, { peerId, protocol }] of sellers.entries()) {
    const route = { ...wanted, peerId }
    // An equal share of the time left, or `SELLER_CHECK_TIMEOUT_MS` when that is more; the last seller has all of it.
    const left = sellers.length - index
    const share = Math.ceil(Math.max(SELLER_CHECK_TIMEOUT_MS, (endsAt - performance.now()) / left))
    const own = left === 1 ? limit : AbortSignal.any([limit, AbortSignal.timeout(share)])
    try {
      if (search.upstream) assertAskedAs(peerId, protocol, search.upstream)
      assertAskedAs(peerId, protocol, await currentAttestedUpstream(route, fetchFn, own))
      return route
    } catch (cause) {
      const error = own.aborted ? new TeeReferenceError(`Antseed peer ${peerId} could not be attested in time`, { retryable: true }) : cause
      if (error instanceof TeeReferenceError) unchecked.set(peerId, performance.now())
      if (limit.aborted) {
        throw new TeeReferenceError(`the search for a TEE seller that can be the reference for ${search.upstreamModel} took too long`, { retryable: true })
      }
      if (!(error instanceof TeeReferenceError)) throw error
      refused.push(error.message)
      retryable ||= error.retryable
    }
  }
  throw new TeeReferenceError(`no TEE seller can be the reference for ${search.upstreamModel}: ${refused.join('; ')
    || `none offers ${search.service} for at most $${maxPrice.inputUsdPerMillion}/$${maxPrice.outputUsdPerMillion} per 1M tokens within the buyer's own limits`}`, { retryable })
}

/**
 * Rejects once the seller, which can raise its price after it was chosen, is no longer among those that qualify by price.
 * The buyer proxy pays for a question at the price it knows when it sends it, and lists that one here.
 */
export async function assertStillWithinPrice(search: TeeReferenceSearch, { peerId }: TeeReferenceRoute, fetchFn: typeof fetch, signal: AbortSignal): Promise<void> {
  if ((await teeSellers(search, fetchFn, signal)).some((seller) => seller.peerId === peerId)) return
  const { service, maxPrice } = search
  throw new TeeReferenceError(`Antseed peer ${peerId} no longer offers ${service} for at most $${maxPrice.inputUsdPerMillion}/$${maxPrice.outputUsdPerMillion} per 1M tokens within the buyer's own limits`)
}

/** Another API of the seller could reach another upstream, so its answers would not count. */
function assertAskedAs(peerId: string, protocol: string, upstream: AttestedUpstream): void {
  if (upstream.protocol !== protocol) {
    throw new TeeReferenceError(`Antseed peer ${peerId} cannot be the reference: it would be asked in ${protocol}, not in ${upstream.protocol}`)
  }
}

/** The sellers that say they run in a TEE, offer the service within the price and pass the buyer's own limits; their attestation is still to be judged. `protocol` is what the buyer proxy would ask each in. */
async function teeSellers({ baseUrl, service, maxPrice }: TeeReferenceSearch, fetchFn: typeof fetch, signal: AbortSignal): Promise<Array<{ peerId: string; price: number; protocol: string }>> {
  let peers: PeerInfo[]
  try {
    const response = await fetchFn(`${new URL(baseUrl).origin}/_antseed/peers?pinnedService=${encodeURIComponent(service)}`, { signal: AbortSignal.any([AbortSignal.timeout(CONTROL_TIMEOUT_MS), signal]) })
    if (!response.ok) throw new Error(`it answered ${response.status}`)
    peers = (await response.json() as { peers: typeof peers }).peers
  } catch (error) {
    throw new TeeReferenceError(`the buyer proxy's sellers cannot be read: ${asError(error).message}`, { retryable: true })
  }
  return peers.flatMap((peer) => {
    if (!parseVerifierCapabilities(peer.capabilities).supported.includes(TEE_VERIFIER_ID)) return []
    // The offer the buyer proxy picks for the question: a seller may have others, at other prices.
    const plan = resolvePinnedChatRoute(peer, service)
    const offer = plan?.serviceId ? findExactAdvertisedServiceOffer(peer, plan.provider, plan.serviceId) : null
    if (!offer) return []
    const { inputUsdPerMillion: input = Infinity, outputUsdPerMillion: output = Infinity, cachedInputUsdPerMillion: cached = 0 } = offer
    const fits = Math.max(input, cached) <= maxPrice.inputUsdPerMillion && output <= maxPrice.outputUsdPerMillion
    return fits ? [{ peerId: peer.peerId, price: input + output, protocol: plan?.selection?.targetProtocol ?? 'openai-chat-completions' }] : []
  })
}

async function control(route: TeeReferenceRoute, fetchFn: typeof fetch, signal: AbortSignal | undefined, path: string, init: RequestInit = {}): Promise<Response> {
  const { origin } = new URL(route.baseUrl)
  try {
    const { token } = JSON.parse(await readFile(join(route.dataDir, teeControlFileName(listeningPort(route.baseUrl))), 'utf8')) as { token: string }
    return await fetchFn(`${origin}/_antseed/verification${path}`, {
      ...init, headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.any([AbortSignal.timeout(CONTROL_TIMEOUT_MS), ...(signal ? [signal] : [])]),
    })
  } catch (error) {
    throw new TeeReferenceError(`the buyer proxy's TEE verification cannot be reached: ${asError(error).message}`, { retryable: true })
  }
}

/** The seller's current evidence, or that of the round `nonce` which covered an answer, also once a newer one has replaced it. */
async function readEvidence(route: TeeReferenceRoute, fetchFn: typeof fetch, signal: AbortSignal | undefined, nonce?: string): Promise<TeeEvidence | undefined> {
  const response = await control(route, fetchFn, signal, `?peerId=${route.peerId}${nonce ? `&nonce=${nonce}` : ''}`)
  if (!response.ok) throw new TeeReferenceError(`the buyer proxy's TEE verification answered ${response.status}`, { retryable: true })
  return (await response.json() as TeeSnapshot).evidence[0]
}

async function checkSeller(route: TeeReferenceRoute, fetchFn: typeof fetch, signal: AbortSignal): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const response = await control(route, fetchFn, signal, '/check', { method: 'POST', body: JSON.stringify({ peerId: route.peerId }) })
    if (response.ok) return
    if (response.status !== 429 || attempt === 5) {
      throw new TeeReferenceError(`Antseed peer ${route.peerId} could not be attested: ${(await response.text()).slice(0, 200)}`, { retryable: true })
    }
    await untilAborted(sleep(CHECK_INTERVAL_MS), signal, 'the check of the reference seller took too long')
  }
}
