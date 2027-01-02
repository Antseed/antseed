import type { AttestationRound } from '@antseed/node'
import { passedSellerNodeClaims, type AttestedSellerConfig, type TeeEvidence } from '@antseed/node/tee-status'
import { anthropicRejectedSamplingFields } from '@antseed/provider-core'
import { isRequestedServiceMatch } from '../proxy/routing.js'

/**
 * Which attested sellers a model audit's reference may come from, decided from one attestation alone. Finding, asking and
 * remembering sellers is `tee-reference.ts`.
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

export function isAttestedUpstream(value: unknown): value is AttestedUpstream {
  const { protocol, endpoint, model } = (value ?? {}) as Partial<Record<string, unknown>>
  return typeof protocol === 'string' && typeof endpoint === 'string' && typeof model === 'string'
}

/**
 * The upstream `evidence` proves to answer the service as the model, or, as text, why it proves no trusted reference.
 * `round` is the evidence's attestation, validated by the caller (`parseAttestationRound`).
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
  if (!round?.channelBinding) return 'the installed TEE verifier does not name its attestation round; update it'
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
  const named = /^(?:([^/]+)\/)?(.+)$/.exec(plain(audited))
  if (!named) return false
  const [, maker, model] = named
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
      // The seller's relay leaves the field out, so the answers would not be of the temperature recorded with them.
      if (protocol === 'anthropic-messages' && anthropicRejectedSamplingFields(model).includes('temperature')) {
        return `${model} takes no temperature on ${origin}, and a reference is asked at set ones`
      }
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
