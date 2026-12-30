import { readFile, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { buildNetworkServiceOffers, type AttestationRound } from '@antseed/node'
import {
  isAttestationNonce,
  isFreshSellerNodeEvidence,
  parseAttestationRound,
  passedSellerNodeClaims,
  TEE_VERIFIER_ID,
  teeControlFileName,
  type AttestedSellerConfig,
  type TeeEvidence,
  type TeeSnapshot,
} from '@antseed/node/tee-status'
import { isRequestedServiceMatch } from '../proxy/routing.js'
import { writeJsonAtomic } from './atomic-files.js'
import type { VerifierModelPricingConfig } from './config-schema.js'
import { sleep, untilAborted } from './utils.js'

/**
 * A model audit's reference on an attested TEE seller: its measured config proves which upstream answers and as
 * which model. The audit judges the seller's attestation round before it asks
 * (`attestReference`), and the round that covers each answer again by the same rule (`judgeTeeReference`). The buyer proxy
 * decides nothing: it asks only over an attested connection, and names its round and the protocol the seller was asked in.
 */

/**
 * The upstreams a reference may come from: the APIs of the audited models' makers, each only for its own models (some
 * also host others'), by the maker in the model's audited id, and Venice for any.
 * Built in and not a setting, so every auditor's reference rests on one list.
 */
export const TRUSTED_REFERENCE_UPSTREAMS: ReadonlyMap<string, string | 'any'> = new Map([
  ['https://api.anthropic.com', 'anthropic'],
  ['https://api.deepseek.com', 'deepseek'],
  ['https://api.moonshot.ai', 'moonshotai'],
  ['https://api.openai.com', 'openai'],
  ['https://api.venice.ai', 'any'],
  ['https://api.x.ai', 'x-ai'],
  ['https://api.xiaomimimo.com', 'xiaomi'],
  ['https://api.z.ai', 'z-ai'],
  ['https://dashscope-intl.aliyuncs.com', 'qwen'],
  ['https://generativelanguage.googleapis.com', 'google'],
])

/**
 * Upstreams that run these audited models in a TEE themselves, by the model's audited id: they serve others outside
 * one, or may later. They count only while the seller's attestation also carries the upstream's own TEE quote, made for
 * that round. The quote alone is not enough: a seller's own gateway has one too, whatever it sends the model to.
 */
export const TEE_REFERENCE_UPSTREAMS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['https://antseed.api.redpill.ai', new Set(['moonshotai/kimi-k3', 'moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3'])],
  ['https://inference.phala.com', new Set(['moonshotai/kimi-k3', 'moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3'])],
])

const VENICE = 'https://api.venice.ai'
/** Other names of a maker in front of its model ids, besides the audited id's own prefix. */
const MAKER_NAMES: Readonly<Record<string, readonly string[]>> = { 'z-ai': ['zai', 'zai-org'] }
/**
 * Venice's own ids of models it names without the dot of their version, by audited id, as its public model list gives them.
 * Each is listed and none derived: `openai-gpt-61-sol-ultrafast` and `openai-gpt-62-sol-pro` are other models.
 */
const VENICE_IDS: ReadonlyMap<string, string> = new Map([
  ['openai/gpt-6.1-sol', 'openai-gpt-61-sol'],
  ['openai/gpt-6.1-terra', 'openai-gpt-61-terra'],
  ['openai/gpt-6.2-astra', 'openai-gpt-62-astra'],
  ['openai/gpt-6.2-sol', 'openai-gpt-62-sol'],
])
const NODE_EVIDENCE = 'seller-node-tee-genuine'
const CONTROL_TIMEOUT_MS = 40_000
/** The most the check before the first question may take, whoever still waits for it. */
const PREFLIGHT_TIMEOUT_MS = 90_000
/** How long a seller that failed is asked only after the others. */
const FAILED_LAST_MS = 30 * 60_000
const EVIDENCE_TRIES = 4
const EVIDENCE_RETRY_MS = 250
/** How long questions rest on one check. Each check also makes the buyer proxy hold the seller's new rounds for longer than this. */
const READY_FOR_MS = 60_000
/** The buyer starts at most one check a second. */
const CHECK_INTERVAL_MS = 1_100
/** The most the saved rounds may take on disk; the oldest go first. */
export const TEE_ATTESTATIONS_MAX_BYTES = 512 * 1024 * 1024

/** Where an attested config sends a question to a service: the upstream's API endpoint and protocol, and the exact model id asked of it. */
export interface AttestedUpstream {
  protocol: string
  /** The endpoint's URL, after the seller's base path and path rewrite. */
  endpoint: string
  model: string
}

/** What the seller must be attested to serve. */
export interface TeeReferenceRequirement {
  /** The model the attested config must serve the service as. */
  upstreamModel: string
  /** The one upstream that may answer: the one a question bank was enrolled on. Any trusted one without it. */
  upstream?: AttestedUpstream
}

export interface TeeReferenceRoute extends TeeReferenceRequirement {
  /** The buyer proxy's API, `http://127.0.0.1:<port>/v1`. */
  baseUrl: string
  peerId: string
  /** The service asked for. */
  service: string
  /** Data directory of the buyer: it holds the proxy's control token, and the attestation records are kept in it. */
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
  constructor(message: string, readonly retryable = false, readonly refused = false) {
    super(message)
    this.name = 'TeeReferenceError'
  }
}

/**
 * An answer came, and was paid, but its attestation is not proven: it does not count, and asking again would pay twice.
 * `retryable` once a seller that was `refused` has been dropped: the question may go to another one.
 */
export class UnprovenAnswerError extends TeeReferenceError {
  constructor(message: string, refused = false, retryable = false) {
    super(message, retryable, refused)
    this.name = 'UnprovenAnswerError'
  }
}

export function isAttestedUpstream(value: unknown): value is AttestedUpstream {
  const { protocol, endpoint, model } = (value ?? {}) as Partial<Record<string, unknown>>
  return typeof protocol === 'string' && typeof endpoint === 'string' && typeof model === 'string'
}

/**
 * The upstream `evidence` proves to answer the service as the model, or, as text, why it proves no trusted reference.
 * `round` is the evidence's raw attestation, validated by the caller (`parseAttestationRound`).
 */
export function judgeTeeReference(
  evidence: TeeEvidence | undefined,
  round: AttestationRound | undefined,
  wanted: TeeReferenceRequirement & { service: string },
): AttestedUpstream | string {
  // The claims themselves, not only the verdict: which claims make a verdict pass is a local setting.
  if (!evidence?.sellerNodeVerified || !passedSellerNodeClaims(evidence.claims)) {
    return evidence?.reason ?? 'its TEE attestation did not pass'
  }
  if (!round?.channelBinding || !round.evidence[NODE_EVIDENCE]) return 'the installed TEE verifier returned no raw attestation; update it'
  if (round.localOverrides.length > 0) return `local verifier settings weaken the check (${round.localOverrides.join(', ')}); unset them on the buyer`
  if (!evidence.sellerConfig) return 'its attestation returned no seller config'
  try {
    return attestedUpstream(evidence.sellerConfig, wanted, round.boundUpstream)
  } catch {
    return 'its attested config has a shape this version cannot read'
  }
}

/**
 * Whether the upstream is asked for exactly the audited model. A path, `latest` or a date may name another snapshot or
 * a customer's own model, so only the case of A to Z, a version's `.` written as `-`, and the maker's own prefix may differ,
 * or it is the id Venice has for the model (`VENICE_IDS`).
 */
function isExactModel(attested: string, audited: string, origin: string): boolean {
  if (origin === VENICE && VENICE_IDS.get(audited.toLowerCase()) === attested) return true
  const plain = (id: string): string => id.replace(/[A-Z]/g, (letter) => letter.toLowerCase()).replaceAll('.', '-')
  const [, maker, model] = /^(?:([^/]+)\/)?(.+)$/.exec(plain(audited))!
  const makers = maker ? [maker, ...(MAKER_NAMES[maker] ?? [])] : []
  return [model, ...makers.flatMap((name) => [`${name}/${model}`, `${name}-${model}`])].includes(plain(attested))
}

interface AttestedProvider {
  endpoint?: { protocol?: string; url?: string }
  fallbackUpstreams?: unknown[]
  services?: Record<string, { upstreamModel?: string; enabled?: boolean }>
}

const sameUpstream = (left: AttestedUpstream, right: AttestedUpstream): boolean =>
  left.protocol === right.protocol && left.endpoint === right.endpoint && left.model === right.model

/** Why the upstream at `origin` is no source of genuine answers of the model; null when it is one. */
function untrustedUpstream(origin: string, upstreamModel: string, boundUpstream: string | undefined): string | null {
  const maker = TRUSTED_REFERENCE_UPSTREAMS.get(origin)
  if (maker) return maker === 'any' || upstreamModel.toLowerCase().startsWith(`${maker}/`) ? null : `which is trusted only for models of ${maker}`
  const models = TEE_REFERENCE_UPSTREAMS.get(origin)
  if (!models) return 'which is not a trusted reference upstream'
  if (!models.has(upstreamModel.toLowerCase())) return `which is not known to run ${upstreamModel} in a TEE`
  return boundUpstream === origin ? null : 'whose own TEE its attestation does not prove for this round'
}

function attestedUpstream(
  config: AttestedSellerConfig,
  { service, upstreamModel, upstream }: TeeReferenceRequirement & { service: string },
  boundUpstream: string | undefined,
): AttestedUpstream | string {
  const { seller } = JSON.parse(config.configJson) as { seller?: { providers?: Record<string, AttestedProvider> } }
  let served: AttestedUpstream | null = null
  // Every provider that offers the service must qualify: the config does not say which one answers.
  for (const provider of Object.values(seller?.providers ?? {})) {
    const services = Object.entries(provider.services ?? {})
    if (services.length === 0) return 'its attested config has a provider that lists no services'
    // A seller hands its services to the provider as one comma-separated list, so such a name offers others than it says.
    if (services.some(([name]) => name.includes(',') || name !== name.trim() || !name)) return 'its attested config has a service name that the seller may read as another'
    // The services the buyer proxy may choose for this name.
    const offered = services.filter(([name, settings]) => settings.enabled !== false && isRequestedServiceMatch(name, service))
    if (offered.length === 0) continue
    const { protocol, url: endpoint } = provider.endpoint ?? {}
    if (!protocol || !endpoint) {
      return `its attestation does not establish the API endpoint it sends ${service} to (an older TEE verifier, or a base URL or path rewrite that is not a known API path)`
    }
    const { origin } = new URL(endpoint)
    const untrusted = untrustedUpstream(origin, upstreamModel, boundUpstream)
    if (untrusted) return `it sends ${service} to ${origin}, ${untrusted}`
    if (provider.fallbackUpstreams?.length) return `it may send ${service} to a fallback upstream`
    for (const [name, settings] of offered) {
      const model = settings.upstreamModel ?? name
      if (!isExactModel(model, upstreamModel, origin)) return `it serves ${service} as ${model}, not ${upstreamModel}`
      const offer = { protocol, endpoint, model }
      if (served && !sameUpstream(served, offer)) {
        return `it may send ${service} to ${served.endpoint} as ${served.model} or to ${endpoint} as ${model}: a reference has one upstream`
      }
      served = offer
    }
    const injected = bodyInjectProblem(config, origin)
    if (injected) return injected
  }
  if (!served) return `its attested config does not offer ${service}`
  return upstream && !sameUpstream(upstream, served)
    ? `it sends ${service} to ${served.endpoint} as ${served.model}, but this question bank was enrolled on ${upstream.endpoint} as ${upstream.model}; it needs a new bank`
    : served
}

/** The fields the seller adds to each request may not change the answer or its token count. */
function bodyInjectProblem({ bodyInject, bodyInjectOmitted }: AttestedSellerConfig, origin: string): string | null {
  const refused = 'its attested OPENAI_BODY_INJECT_JSON changes requests in a way a reference may not'
  if (bodyInjectOmitted) return refused
  let fields: Record<string, unknown>
  try {
    fields = JSON.parse(bodyInject ?? '{}') as Record<string, unknown>
  } catch {
    return refused
  }
  const { store, venice_parameters: venice, ...others } = fields ?? {}
  const noVenicePrompt = JSON.stringify(venice) === '{"include_venice_system_prompt":false}'
  if (Object.keys(others).length > 0 || (store !== undefined && store !== false) || (venice !== undefined && !noVenicePrompt)) return refused
  return origin === VENICE && !noVenicePrompt
    ? 'Venice adds its own system prompt to its requests: the seller must set venice_parameters.include_venice_system_prompt to false in OPENAI_BODY_INJECT_JSON'
    : null
}

interface Gate {
  /** The rounds that passed `judgeTeeReference`, by nonce, with the protocol each is attested for. */
  accepted: Map<string, string>
  /** Rounds, by nonce, whose answers cannot count although they passed, and why: shared by every upstream asked of the seller. */
  misasked: Map<string, string>
  /** The check before the first request, shared by its callers; cleared when a round is refused, so nothing more is asked on an old pass. */
  ready: Promise<unknown> | null
  /** When `ready` was started (`performance.now()`). */
  readyAt: number
}
const gates = new Map<string, Gate>()
const misaskedRounds = new Map<string, Gate['misasked']>()

/** The entry of `key` in `map`, made when there is none. */
function entryOf<T>(map: Map<string, T>, key: readonly unknown[], make: () => T): T {
  const name = JSON.stringify(key)
  const entry = map.get(name) ?? make()
  map.set(name, entry)
  return entry
}

function gateOf(route: TeeReferenceRoute): Gate {
  const seller = [route.baseUrl, route.peerId, route.service, route.upstreamModel, route.dataDir]
  return entryOf(gates, [...seller, route.upstream ?? null], () => ({
    accepted: new Map(), misasked: entryOf(misaskedRounds, seller, () => new Map()), ready: null, readyAt: 0,
  }))
}

/**
 * Resolves once the seller's attestation qualifies it as this reference: no question is asked before that. Callers
 * share one check for `READY_FOR_MS`: a seller that moves meanwhile is found by the round of its next answer, which does
 * not count. `signal` ends only this caller's wait, and the check goes on for the others.
 */
export async function attestReference(route: TeeReferenceRoute, fetchFn: typeof fetch, signal?: AbortSignal): Promise<void> {
  const gate = gateOf(route)
  if (!gate.ready || performance.now() - gate.readyAt >= READY_FOR_MS) {
    gate.readyAt = performance.now()
    const ready = currentAttestedUpstream(route, fetchFn)
    gate.ready = ready
    ready.catch(() => { if (gate.ready === ready) gate.ready = null })
  }
  await untilAborted(gate.ready, signal, 'the wait for the reference seller\'s attestation was cancelled')
}

/** The upstream the seller is attested to use as this reference now, never from an earlier check of this process. */
export async function currentAttestedUpstream(route: TeeReferenceRoute, fetchFn: typeof fetch): Promise<AttestedUpstream> {
  const signal = AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS)
  let evidence = await readEvidence(route, fetchFn, signal)
  // A buyer keeps no raw round until this first read of the seller, so its earlier pass is attested again, as an expired one is.
  if (!isFreshSellerNodeEvidence(evidence) || !evidence?.attestation) {
    await checkSeller(route, fetchFn, signal)
    evidence = await readEvidence(route, fetchFn, signal)
    if (evidence?.sellerNodeVerified && !isFreshSellerNodeEvidence(evidence)) {
      throw new TeeReferenceError(`Antseed peer ${route.peerId} cannot be the reference: its attestation has expired`, true)
    }
  }
  return accept(route, gateOf(route), evidence)
}

/** What the buyer proxy says of an answer: the attestation round of its connection, and the protocol the seller was asked in. */
export interface AnswerCover { nonce: string | null; protocol: string | null }

/**
 * Judges the round the buyer proxy names for the connection of an answer, and keeps it: each new round may bring another
 * config. `protocol` is the one the proxy says it asked the seller in: another API could reach another upstream.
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
  // A round whose file was pruned meanwhile is read and kept again: each answer's evidence is there when it is recorded.
  if (gate.accepted.get(nonce) === protocol && await stat(teeAttestationPath(route.dataDir, nonce)).catch(() => null)) return nonce
  const evidence = await readEvidence(route, fetchFn, signal, nonce)
  if (evidence?.attestation?.nonce !== nonce) {
    gate.ready = null
    throw new TeeReferenceError('the attestation of a reference answer is no longer held by the buyer proxy', true)
  }
  const attested = await accept(route, gate, evidence)
  if (attested.protocol !== protocol) {
    gate.misasked.set(nonce, `it is attested for ${attested.protocol}, but was asked in ${protocol ?? 'an unknown protocol'}`)
    refuse(route, gate, gate.misasked.get(nonce)!)
  }
  return nonce
}

/**
 * `assertAttestedAnswer` for an answer that was received, and so paid. Only the local look-up of its round is tried
 * again, never the question.
 */
export async function assertPaidAnswer(route: TeeReferenceRoute, cover: AnswerCover, fetchFn: typeof fetch, signal?: AbortSignal): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await assertAttestedAnswer(route, cover, fetchFn, signal)
    } catch (error) {
      if (!(error instanceof TeeReferenceError && error.retryable) || attempt === EVIDENCE_TRIES || signal?.aborted) {
        throw new UnprovenAnswerError(`an answer was received but its attestation is not proven: ${error instanceof Error ? error.message : String(error)}`,
          error instanceof TeeReferenceError && error.refused)
      }
      await untilAborted(sleep(EVIDENCE_RETRY_MS * attempt), signal, 'the look-up was cancelled').catch(() => undefined)
    }
  }
}

/** The next question checks the seller's attestation again first: the buyer proxy did not send this one. */
export function recheckReference(route: TeeReferenceRoute): void {
  gateOf(route).ready = null
}

/** Where the raw rounds of reference sellers are kept, one file per nonce. */
export function teeAttestationPath(dataDir: string, nonce: string): string {
  return join(dataDir, 'verifier', 'tee-attestations', `${nonce}.json`)
}

async function accept(route: TeeReferenceRoute, gate: Gate, evidence: TeeEvidence | undefined): Promise<AttestedUpstream> {
  const round = parseAttestationRound(evidence?.attestation)
  // Kept before it is judged: a refused round is evidence too.
  if (round) {
    const path = teeAttestationPath(route.dataDir, round.nonce)
    await writeJsonAtomic(path, evidence)
    await pruneAttestations(dirname(path))
  }
  const judged = judgeTeeReference(evidence, round, route)
  const misasked = round && gate.misasked.get(round.nonce)
  if (typeof judged === 'string' || !round || misasked) {
    return refuse(route, gate, misasked ?? String(judged), evidence?.unavailable === true || evidence?.checking === true)
  }
  gate.accepted.set(round.nonce, judged.protocol)
  return judged
}

function refuse(route: TeeReferenceRoute, gate: Gate, reason: string, retryable = false): never {
  gate.ready = null
  throw new TeeReferenceError(`Antseed peer ${route.peerId} cannot be the reference: ${reason}`, retryable, !retryable)
}

/**
 * Removes the oldest saved rounds of `directory` until the rest fit in `maxBytes`. Another audit may be doing the same,
 * or still be writing a round: only the finished `<nonce>.json` files count.
 */
export async function pruneAttestations(directory: string, maxBytes = TEE_ATTESTATIONS_MAX_BYTES): Promise<void> {
  const saved = (await readdir(directory)).filter((name) => name.endsWith('.json') && isAttestationNonce(name.slice(0, -'.json'.length)))
  const files = (await Promise.all(saved.map(async (name) => {
    const path = join(directory, name)
    const found = await stat(path).catch(() => null)
    return found?.isFile() ? [{ path, size: found.size, writtenAt: found.mtimeMs }] : []
  }))).flat().sort((left, right) => right.writtenAt - left.writtenAt)
  let kept = 0
  for (const { path, size } of files) {
    kept += size
    if (kept > maxBytes) await rm(path, { force: true })
  }
}

interface Choice {
  /** The search that found the seller in use, or still looks for one, shared by its callers. */
  search: Promise<TeeReferenceRoute> | null
  /** The seller in use, once found. */
  seller: TeeReferenceRoute | null
  /**
   * When each seller last failed as this reference (`performance.now()`): for a while it is tried only after the others.
   * Shared by every upstream and price: a new bank, which looks on any upstream, must not start on the seller that just failed.
   */
  failed: Map<string, number>
}
/** Routes that failed: each search gives a new one, so a late failure of an earlier choice says nothing about a later one. */
const dropped = new WeakSet<TeeReferenceRoute>()
const choices = new Map<string, Choice>()
const failures = new Map<string, Choice['failed']>()

function choiceOf({ baseUrl, service, upstreamModel, upstream, dataDir, maxPrice }: TeeReferenceSearch): Choice {
  const model = [baseUrl, service, upstreamModel, dataDir]
  return entryOf(choices, [...model, upstream ?? null, maxPrice], () => ({
    search: null, seller: null, failed: entryOf(failures, model, () => new Map()),
  }))
}

/**
 * A seller that qualifies as this reference: which one does not matter, only the upstream it is attested to ask. One
 * seller answers until it fails (`dropTeeSeller`), or until `again` asks for a new search: sellers and prices change.
 * `signal` ends only this caller's wait. `silent`: attested upstreams (`upstreamKey`) a new search leaves out.
 */
export async function findTeeSeller(search: TeeReferenceSearch, fetchFn: typeof fetch, signal?: AbortSignal, again = false, silent?: ReadonlySet<string>): Promise<TeeReferenceRoute> {
  const choice = choiceOf(search)
  if (!choice.search || again) {
    choice.seller = null
    const started = searchTeeSeller(search, choice, fetchFn, silent)
    choice.search = started
    started.then(
      (seller) => { if (choice.search === started) choice.seller = seller },
      () => { if (choice.search === started) choice.search = null },
    )
  }
  return untilAborted(choice.search, signal, 'the search for an attested reference seller was cancelled')
}

/** The next question looks for another seller than `seller`, as `findTeeSeller` gave it, which could not answer. */
export function dropTeeSeller(search: TeeReferenceSearch, seller: TeeReferenceRoute): void {
  const choice = choiceOf(search)
  // Several questions may fail on one seller: only the first drops it, and none drops its successor or its own later choice.
  if (dropped.has(seller)) return
  dropped.add(seller)
  choice.failed.set(seller.peerId, performance.now())
  if (choice.seller !== seller) return
  choice.search = null
  choice.seller = null
}

export const upstreamKey = (upstream: AttestedUpstream): string => JSON.stringify([upstream.protocol, upstream.endpoint, upstream.model])

async function searchTeeSeller(search: TeeReferenceSearch, choice: Choice, fetchFn: typeof fetch, silent?: ReadonlySet<string>): Promise<TeeReferenceRoute> {
  const { maxPrice, ...wanted } = search
  const started = performance.now()
  const failedAt = (peerId: string): number => {
    const at = choice.failed.get(peerId) ?? -Infinity
    return started - at < FAILED_LAST_MS ? at : -Infinity
  }
  const sellers = await teeSellers(search, fetchFn)
  const refused: string[] = []
  let retryable = sellers.length === 0
  let failedMeanwhile: TeeReferenceRoute | null = null
  while (sellers.length > 0) {
    // Ordered at each step: a seller may fail while this search runs.
    sellers.sort((left, right) => Number(failedAt(left.peerId) > failedAt(right.peerId)) - Number(failedAt(left.peerId) < failedAt(right.peerId))
      || left.price - right.price || (left.peerId < right.peerId ? -1 : 1))
    const { peerId } = sellers.shift()!
    const route = { ...wanted, peerId }
    try {
      const upstream = await currentAttestedUpstream(route, fetchFn)
      if (silent?.has(upstreamKey(upstream))) {
        refused.push(`Antseed peer ${peerId} uses ${upstream.endpoint}, whose sellers do not answer`)
        continue
      }
      if (failedAt(peerId) < started) return route
      failedMeanwhile ??= route
    } catch (error) {
      if (!(error instanceof TeeReferenceError)) throw error
      refused.push(error.message)
      retryable ||= error.retryable
    }
  }
  if (failedMeanwhile) return failedMeanwhile
  throw new TeeReferenceError(`no TEE seller can be the reference for ${search.upstreamModel}: ${refused.join('; ')
    || `none offers ${search.service} for at most $${maxPrice.inputUsdPerMillion}/$${maxPrice.outputUsdPerMillion} per 1M tokens`}`, retryable)
}

/** The sellers that say they run in a TEE and offer the service within the price; their attestation is still to be judged. */
async function teeSellers({ baseUrl, service, maxPrice }: TeeReferenceSearch, fetchFn: typeof fetch): Promise<Array<{ peerId: string; price: number }>> {
  let peers: Parameters<typeof buildNetworkServiceOffers>[0]
  try {
    const response = await fetchFn(`${new URL(baseUrl).origin}/_antseed/peers`, { signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS) })
    if (!response.ok) throw new Error(`it answered ${response.status}`)
    peers = (await response.json() as { peers: typeof peers }).peers
  } catch (error) {
    throw new TeeReferenceError(`the buyer proxy's sellers cannot be read: ${error instanceof Error ? error.message : String(error)}`, true)
  }
  const prices = new Map<string, number>()
  for (const offer of buildNetworkServiceOffers(peers, { only: (_provider, name) => isRequestedServiceMatch(name, service) })) {
    if (!offer.advertisedVerifierIds?.includes(TEE_VERIFIER_ID)) continue
    const { inputUsdPerMillion: input = Infinity, outputUsdPerMillion: output = Infinity, cachedInputUsdPerMillion: cached = 0 } = offer
    const fits = Math.max(input, cached) <= maxPrice.inputUsdPerMillion && output <= maxPrice.outputUsdPerMillion
    // Every offer must fit: the buyer proxy picks among them.
    prices.set(offer.peerId, Math.max(prices.get(offer.peerId) ?? 0, fits ? input + output : Infinity))
  }
  return [...prices].filter(([, price]) => price < Infinity).map(([peerId, price]) => ({ peerId, price }))
}

async function control(route: TeeReferenceRoute, fetchFn: typeof fetch, signal: AbortSignal | undefined, path: string, init: RequestInit = {}): Promise<Response> {
  const { origin, protocol, port } = new URL(route.baseUrl)
  // A URL leaves out its protocol's own port.
  const listensOn = Number(port || (protocol === 'https:' ? 443 : 80))
  try {
    const { token } = JSON.parse(await readFile(join(route.dataDir, teeControlFileName(listensOn)), 'utf8')) as { token: string }
    return await fetchFn(`${origin}/_antseed/verification${path}`, {
      ...init, headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.any([AbortSignal.timeout(CONTROL_TIMEOUT_MS), ...(signal ? [signal] : [])]),
    })
  } catch (error) {
    throw new TeeReferenceError(`the buyer proxy's TEE verification cannot be reached: ${error instanceof Error ? error.message : String(error)}`, true)
  }
}

async function readEvidence(route: TeeReferenceRoute, fetchFn: typeof fetch, signal: AbortSignal | undefined, nonce?: string): Promise<TeeEvidence | undefined> {
  const response = await control(route, fetchFn, signal, `?peerId=${route.peerId}${nonce ? `&attestation=${nonce}` : ''}`)
  if (!response.ok) throw new TeeReferenceError(`the buyer proxy's TEE verification answered ${response.status}`, true)
  return (await response.json() as TeeSnapshot).evidence[0]
}

async function checkSeller(route: TeeReferenceRoute, fetchFn: typeof fetch, signal: AbortSignal): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const response = await control(route, fetchFn, signal, '/check', { method: 'POST', body: JSON.stringify({ peerId: route.peerId }) })
    if (response.ok) return
    if (response.status !== 429 || attempt === 5) {
      throw new TeeReferenceError(`Antseed peer ${route.peerId} could not be attested: ${(await response.text()).slice(0, 200)}`, true)
    }
    await untilAborted(sleep(CHECK_INTERVAL_MS), signal, 'the check of the reference seller took too long')
  }
}
