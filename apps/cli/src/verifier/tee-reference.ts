import { readFile, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AttestationRound } from '@antseed/node'
import {
  isAttestationNonce,
  parseAttestationRound,
  passedSellerNodeClaims,
  teeControlFileName,
  type AttestedSellerConfig,
  type TeeEvidence,
  type TeeSnapshot,
} from '@antseed/node/tee-status'
import { isRequestedServiceMatch } from '../proxy/routing.js'
import { writeJsonAtomic } from './atomic-files.js'
import { sleep, untilAborted } from './utils.js'

/**
 * A model audit's reference on an attested TEE seller: its measured config proves which upstream answers and as
 * which model. The buyer proxy sends a question only on a connection whose attestation round passes
 * `judgeTeeReference`, and the audit judges the round of each answer again by the same rule.
 */

/**
 * The upstreams a reference may come from: the APIs of the audited models' makers, and Venice.
 * Built in and not a setting, so every auditor's reference rests on one list.
 */
export const TRUSTED_REFERENCE_UPSTREAMS: ReadonlySet<string> = new Set([
  'https://api.anthropic.com',
  'https://api.deepseek.com',
  'https://api.moonshot.ai',
  'https://api.openai.com',
  'https://api.venice.ai',
  'https://api.x.ai',
  'https://api.xiaomimimo.com',
  'https://api.z.ai',
  'https://dashscope-intl.aliyuncs.com',
  'https://generativelanguage.googleapis.com',
])

const VENICE = 'https://api.venice.ai'
/** Other names of a maker in front of its model ids, besides the audited id's own prefix. */
const MAKER_NAMES: Readonly<Record<string, readonly string[]>> = { 'z-ai': ['zai', 'zai-org'] }
const NODE_EVIDENCE = 'seller-node-tee-genuine'
const CONTROL_TIMEOUT_MS = 40_000
/** The most the check before the first question may take, whoever still waits for it. */
const PREFLIGHT_TIMEOUT_MS = 90_000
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

/** What the seller must be attested to serve; also the value of `ANTSEED_TEE_REFERENCE_HEADER`. */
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

/** The seller cannot be this reference, or, when `retryable`, its attestation could not be read this time. */
export class TeeReferenceError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message)
    this.name = 'TeeReferenceError'
  }
}

export function isAttestedUpstream(value: unknown): value is AttestedUpstream {
  const { protocol, endpoint, model } = (value ?? {}) as Partial<Record<string, unknown>>
  return typeof protocol === 'string' && typeof endpoint === 'string' && typeof model === 'string'
}

/** The requirement a request names in `ANTSEED_TEE_REFERENCE_HEADER`; null when it is malformed. */
export function parseTeeReferenceRequirement(header: string): TeeReferenceRequirement | null {
  try {
    const { upstreamModel, upstream } = JSON.parse(header) as Partial<Record<string, unknown>>
    if (typeof upstreamModel !== 'string' || !upstreamModel || (upstream !== undefined && !isAttestedUpstream(upstream))) return null
    return { upstreamModel, ...(upstream ? { upstream } : {}) }
  } catch {
    return null
  }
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
    return attestedUpstream(evidence.sellerConfig, wanted)
  } catch {
    return 'its attested config has a shape this version cannot read'
  }
}

/**
 * Whether the upstream is asked for exactly the audited model. A path, `latest` or a date may name another snapshot or
 * a customer's own model, so only the case of A to Z, a version's `.` written as `-`, and the maker's own prefix may differ.
 */
function isExactModel(attested: string, audited: string): boolean {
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

function attestedUpstream(config: AttestedSellerConfig, { service, upstreamModel, upstream }: TeeReferenceRequirement & { service: string }): AttestedUpstream | string {
  const { seller } = JSON.parse(config.configJson) as { seller?: { providers?: Record<string, AttestedProvider> } }
  let served: AttestedUpstream | null = null
  // Every provider that offers the service must qualify: the config does not say which one answers.
  for (const provider of Object.values(seller?.providers ?? {})) {
    const services = Object.entries(provider.services ?? {})
    if (services.length === 0) return 'its attested config has a provider that lists no services'
    // The services the buyer proxy may choose for this name.
    const offered = services.filter(([name, settings]) => settings.enabled !== false && isRequestedServiceMatch(name, service))
    if (offered.length === 0) continue
    const { protocol, url: endpoint } = provider.endpoint ?? {}
    if (!protocol || !endpoint) {
      return `its attestation does not establish the API endpoint it sends ${service} to (an older TEE verifier, or a base URL or path rewrite that is not a known API path)`
    }
    const { origin } = new URL(endpoint)
    if (!TRUSTED_REFERENCE_UPSTREAMS.has(origin)) return `it sends ${service} to ${origin}, which is not a trusted reference upstream`
    if (provider.fallbackUpstreams?.length) return `it may send ${service} to a fallback upstream`
    for (const [name, settings] of offered) {
      const model = settings.upstreamModel ?? name
      if (!isExactModel(model, upstreamModel)) return `it serves ${service} as ${model}, not ${upstreamModel}`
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
  /** Nonces of the rounds that passed `judgeTeeReference`. */
  accepted: Set<string>
  /** The check before the first request, shared by its callers; cleared when a round is refused, so nothing more is asked on an old pass. */
  ready: Promise<unknown> | null
}
const gates = new Map<string, Gate>()

function gateOf(route: TeeReferenceRoute): Gate {
  const key = JSON.stringify([route.baseUrl, route.peerId, route.service, route.upstreamModel, route.upstream ?? null, route.dataDir])
  const gate = gates.get(key) ?? { accepted: new Set(), ready: null }
  gates.set(key, gate)
  return gate
}

/**
 * Resolves once the seller's attestation qualifies it as this reference: no question is asked before that. Callers
 * share one check: `signal` ends only this caller's wait, and the check goes on for the others.
 */
export async function attestReference(route: TeeReferenceRoute, fetchFn: typeof fetch, signal?: AbortSignal): Promise<void> {
  const gate = gateOf(route)
  if (!gate.ready) {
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
  // A buyer keeps no raw round until this first read of the seller, so its earlier pass is attested again.
  if (!evidence?.sellerNodeVerified || !evidence.attestation) {
    await checkSeller(route, fetchFn, signal)
    evidence = await readEvidence(route, fetchFn, signal)
  }
  return accept(route, gateOf(route), evidence)
}

/**
 * Judges the round the buyer proxy names for a connection, and keeps it: each new round may bring another config. The
 * proxy also names the round it refused to send a question on, so this gives the reason and keeps that evidence.
 */
export async function assertAttestedAnswer(route: TeeReferenceRoute, nonce: string | null, fetchFn: typeof fetch, signal?: AbortSignal): Promise<string> {
  const gate = gateOf(route)
  if (!isAttestationNonce(nonce)) {
    throw new TeeReferenceError(`Antseed peer ${route.peerId} cannot be the reference: the buyer proxy did not name the attestation of its answer; update the buyer and its TEE verifier`)
  }
  if (gate.accepted.has(nonce)) return nonce
  const evidence = await readEvidence(route, fetchFn, signal, nonce)
  if (evidence?.attestation?.nonce !== nonce) {
    gate.ready = null
    throw new TeeReferenceError('the attestation of a reference answer is no longer held by the buyer proxy', true)
  }
  await accept(route, gate, evidence)
  return nonce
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
  if (typeof judged === 'string' || !round) {
    gate.ready = null
    throw new TeeReferenceError(`Antseed peer ${route.peerId} cannot be the reference: ${String(judged)}`, evidence?.unavailable === true || evidence?.checking === true)
  }
  gate.accepted.add(round.nonce)
  return judged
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
