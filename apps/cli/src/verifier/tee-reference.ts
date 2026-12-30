import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sameCanonicalModel } from '@antseed/node/model-identity'
import {
  parseAttestationRound,
  passedSellerNodeClaims,
  teeControlFileName,
  type AttestedSellerConfig,
  type TeeEvidence,
  type TeeSnapshot,
} from '@antseed/node/tee-status'
import { writeJsonAtomic } from './atomic-files.js'
import { sleep } from './utils.js'

/**
 * A model audit's reference on an attested TEE seller: its measured config proves which upstream answers and as
 * which model. An answer counts only when the attestation round of its connection passes `teeReferenceProblem`.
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
/** Upstream of a provider whose config names none, for the text plugins a TEE seller may run. */
const DEFAULT_ORIGINS: Readonly<Record<string, string>> = { openai: 'https://api.openai.com', anthropic: 'https://api.anthropic.com' }
const NODE_EVIDENCE = 'seller-node-tee-genuine'
const CONTROL_TIMEOUT_MS = 40_000
/** The buyer starts at most one check a second. */
const CHECK_INTERVAL_MS = 1_100

export interface TeeReferenceRoute {
  /** The buyer proxy's API, `http://127.0.0.1:<port>/v1`. */
  baseUrl: string
  peerId: string
  /** The service asked for. */
  service: string
  /** The model the attested config must serve it as. */
  upstreamModel: string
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

/** Why `evidence` does not prove a trusted reference for the model; null when it does. */
export function teeReferenceProblem(
  evidence: TeeEvidence | undefined,
  wanted: Pick<TeeReferenceRoute, 'service' | 'upstreamModel'>,
): string | null {
  // The claims themselves, not only the verdict: which claims make a verdict pass is a local setting.
  if (!evidence?.sellerNodeVerified || !passedSellerNodeClaims(evidence.claims)) {
    return evidence?.reason ?? 'its TEE attestation did not pass'
  }
  const round = parseAttestationRound(evidence.attestation)
  if (!round?.channelBinding || !round.evidence[NODE_EVIDENCE]) return 'the installed TEE verifier returned no raw attestation; update it'
  if (round.localOverrides.length > 0) return `local verifier settings weaken the check (${round.localOverrides.join(', ')}); unset them on the buyer`
  if (!evidence.sellerConfig) return 'its attestation returned no seller config'
  return upstreamProblem(evidence.sellerConfig, wanted)
}

interface AttestedProvider {
  plugin?: string
  baseUrl?: string
  fallbackUpstreams?: unknown[]
  services?: Record<string, { upstreamModel?: string; enabled?: boolean }>
}

function upstreamProblem(config: AttestedSellerConfig, { service, upstreamModel }: Pick<TeeReferenceRoute, 'service' | 'upstreamModel'>): string | null {
  const { seller } = JSON.parse(config.configJson) as { seller?: { providers?: Record<string, AttestedProvider> } }
  let served = false
  // Every provider that offers the service must qualify: the config does not say which one answers.
  for (const provider of Object.values(seller?.providers ?? {})) {
    const services = Object.entries(provider.services ?? {})
    if (services.length === 0) return 'its attested config has a provider that lists no services'
    const offered = services.filter(([name, settings]) => settings.enabled !== false
      && (name.trim().toLowerCase() === service.trim().toLowerCase() || sameCanonicalModel(name, service)))
    if (offered.length === 0) continue
    served = true
    const origin = provider.baseUrl ?? DEFAULT_ORIGINS[provider.plugin?.replace(/^@antseed\/provider-/, '') ?? '']
    if (!origin || !TRUSTED_REFERENCE_UPSTREAMS.has(origin)) return `it sends ${service} to ${origin ?? 'an unnamed upstream'}, which is not a trusted reference upstream`
    if (provider.fallbackUpstreams?.length) return `it may send ${service} to a fallback upstream`
    for (const [name, settings] of offered) {
      const model = settings.upstreamModel ?? name
      if (!sameCanonicalModel(model, upstreamModel)) return `it serves ${service} as ${model}, not ${upstreamModel}`
    }
    const injected = bodyInjectProblem(config, origin)
    if (injected) return injected
  }
  return served ? null : `its attested config does not offer ${service}`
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
  /** Nonces of the rounds that passed `teeReferenceProblem`. */
  accepted: Set<string>
  /** The check before the first request; cleared when a round is refused, so nothing more is sent on an old pass. */
  ready: Promise<void> | null
}
const gates = new Map<string, Gate>()

function gateOf(route: TeeReferenceRoute): Gate {
  const key = JSON.stringify([route.baseUrl, route.peerId, route.service, route.upstreamModel, route.dataDir])
  const gate = gates.get(key) ?? { accepted: new Set(), ready: null }
  gates.set(key, gate)
  return gate
}

/** Resolves once the seller's attestation qualifies it as this reference: no question is sent before that. */
export async function attestReference(route: TeeReferenceRoute, fetchFn: typeof fetch): Promise<void> {
  const gate = gateOf(route)
  gate.ready ??= (async () => {
    let evidence = await readEvidence(route, fetchFn)
    if (!evidence?.sellerNodeVerified) {
      await checkSeller(route, fetchFn)
      evidence = await readEvidence(route, fetchFn)
    }
    await accept(route, gate, evidence)
  })()
  const ready = gate.ready
  await ready.catch((error: unknown) => {
    if (gate.ready === ready) gate.ready = null
    throw error
  })
}

/** Accepts an answer by the round the buyer proxy names for its connection: each new round may bring another config. */
export async function assertAttestedAnswer(route: TeeReferenceRoute, nonce: string | null, fetchFn: typeof fetch): Promise<string> {
  const gate = gateOf(route)
  if (!nonce || !/^[0-9a-f]{64}$/.test(nonce)) {
    throw new TeeReferenceError(`Antseed peer ${route.peerId} cannot be the reference: the buyer proxy did not name the attestation of its answer; update the buyer and its TEE verifier`)
  }
  if (gate.accepted.has(nonce)) return nonce
  const evidence = await readEvidence(route, fetchFn, nonce)
  if (evidence?.attestation?.nonce !== nonce) throw new TeeReferenceError('the attestation of a reference answer is no longer held by the buyer proxy', true)
  await accept(route, gate, evidence)
  return nonce
}

/** Where the raw rounds of reference sellers are kept, one file per nonce. */
export function teeAttestationPath(dataDir: string, nonce: string): string {
  return join(dataDir, 'verifier', 'tee-attestations', `${nonce}.json`)
}

async function accept(route: TeeReferenceRoute, gate: Gate, evidence: TeeEvidence | undefined): Promise<void> {
  const nonce = parseAttestationRound(evidence?.attestation)?.nonce
  // Kept before it is judged: a refused round is evidence too.
  if (nonce) await writeJsonAtomic(teeAttestationPath(route.dataDir, nonce), evidence)
  const problem = teeReferenceProblem(evidence, route)
  if (problem || !nonce) {
    gate.ready = null
    throw new TeeReferenceError(`Antseed peer ${route.peerId} cannot be the reference: ${problem}`, evidence?.unavailable === true || evidence?.checking === true)
  }
  gate.accepted.add(nonce)
}

async function control(route: TeeReferenceRoute, fetchFn: typeof fetch, path: string, init: RequestInit = {}): Promise<Response> {
  const { origin, port } = new URL(route.baseUrl)
  try {
    const { token } = JSON.parse(await readFile(join(route.dataDir, teeControlFileName(Number(port))), 'utf8')) as { token: string }
    return await fetchFn(`${origin}/_antseed/verification${path}`, {
      ...init, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    })
  } catch (error) {
    throw new TeeReferenceError(`the buyer proxy's TEE verification cannot be reached: ${error instanceof Error ? error.message : String(error)}`, true)
  }
}

async function readEvidence(route: TeeReferenceRoute, fetchFn: typeof fetch, nonce?: string): Promise<TeeEvidence | undefined> {
  const response = await control(route, fetchFn, `?peerId=${route.peerId}${nonce ? `&attestation=${nonce}` : ''}`)
  if (!response.ok) throw new TeeReferenceError(`the buyer proxy's TEE verification answered ${response.status}`, true)
  return (await response.json() as TeeSnapshot).evidence[0]
}

async function checkSeller(route: TeeReferenceRoute, fetchFn: typeof fetch): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const response = await control(route, fetchFn, '/check', { method: 'POST', body: JSON.stringify({ peerId: route.peerId }) })
    if (response.ok) return
    if (response.status !== 429 || attempt === 5) {
      throw new TeeReferenceError(`Antseed peer ${route.peerId} could not be attested: ${(await response.text()).slice(0, 200)}`, true)
    }
    await sleep(CHECK_INTERVAL_MS)
  }
}
