import { parseStrictJson } from './strict-json.js'

/** Here too for browser code, which can't load the package's main entry. */
export { TEE_POLICY_BLOCKED_CODE } from '@antseed/protocol/http'

export const TEE_VERIFIER_ID = 'antseed-verifier'
export const TEE_MAX_AGE_MS = 5 * 60_000
export const TEE_BADGE_MAX_AGE_MS = 24 * 60 * 60_000
export const TEE_REQUIRED_CLAIMS = [
  'antseed-verifier:seller-node-tee-genuine',
  'antseed-verifier:seller-bound',
] as const
/** Optional claim: the downstream inference provider also runs in a genuine TEE. */
export const TEE_PROVIDER_CLAIM = 'antseed-verifier:seller-provider-tee-genuine'
/** Reported with a passing seller node: the https origins its measured config sends prompts to, comma-separated. */
export const TEE_UPSTREAMS_CLAIM = 'antseed-verifier:seller-node-upstreams'
/** Optional claim: the provider's measurements match the buyer's approved list. */
export const TEE_PROVIDER_MEASURED_CLAIM = 'antseed-verifier:seller-provider-measured-image'
/** Optional claim: the provider's GPUs run NVIDIA Confidential Computing. */
export const TEE_PROVIDER_GPU_CC_CLAIM = 'antseed-verifier:seller-provider-gpu-cc'
/**
 * Request header asking for a TEE level, `sealed` or `private`, on top of the key's policy. Like
 * `x-antseed-require-tee` it can only narrow; any other value is refused, never ignored.
 */
export const ANTSEED_TEE_LEVEL_HEADER = 'x-antseed-tee-level'

export const MAX_ATTESTED_CONFIG_JSON_LENGTH = 262_144
export const MAX_ATTESTED_BODY_INJECT_LENGTH = 8_192

export interface AttestedSellerConfig {
  platform: 'dstack' | 'confidential-space'
  /**
   * A fixed list of fields of the attested seller config, as JSON: per provider in `seller.providers`
   * its `plugin`, `baseUrl` (origin only, absent when not configured), `fallbackUpstreams` (`baseUrl` as origin, `upstreamModel`
   * per service) and `services` (`upstreamModel`, `imageEditModel`, `extraProtocols`, `enabled`).
   */
  configJson: string
  bodyInject?: string
  bodyInjectOmitted?: boolean
}

/**
 * What one attestation round proved, typed by the verifier. A tier rests on these and the claims
 * together, never on a claim's wording. Mirrors `AttestedTeeFacts` in `@antseed/antseed-verifier`.
 */
export interface AttestedTeeFacts {
  schemaVersion: 1
  nodeVerified: boolean
  providerTeeVerified: boolean
  /** True only when the provider's quote matched a declared report_data scheme for this round. */
  providerFreshnessBound: boolean
  /** True only when the provider's image matched the buyer's approved list, on a quote bound to this round. */
  providerMeasured: boolean
  providerGpuCcStatus: 'passed' | 'failed' | 'absent'
  /** The provider quote's origin, checked to be one of the seller node's upstreams. */
  providerOrigin?: string
  /** The buyer's measured-image policy is set but unusable. */
  malformedPolicy?: boolean
}

export interface TeeClaim {
  claim: string
  ok: boolean
  detail?: string
}
export interface TeeEvidence {
  peerId: string
  verifierId: string
  verifierVersion?: string
  fingerprint: string
  checkedAt: number
  expiresAt: number
  sellerNodeVerified: boolean
  claims: TeeClaim[]
  sellerConfig?: AttestedSellerConfig
  teeFacts?: AttestedTeeFacts
  reason?: string
  checking?: boolean
  unavailable?: boolean
}
export interface TeeSnapshot {
  sessionId: string
  verificationEnabled: boolean
  evidence: TeeEvidence[]
}
export interface DesktopTeeStatus {
  snapshot: TeeSnapshot | null
  error?: string
}

/**
 * How far a verified seller's TEE reaches: `end-to-end` when the upstream provider is attested
 * too, `seller-node` when only the seller node is (e.g. it forwards to a non-TEE model API).
 */
export type TeeScope = 'end-to-end' | 'seller-node'

function passedClaim(claims: readonly TeeClaim[], required: string): boolean {
  const matches = claims.filter((claim) => claim.claim === required)
  return matches.length > 0 && matches.every((claim) => claim.ok === true)
}

export function passedSellerNodeClaims(claims: readonly TeeClaim[]): boolean {
  return TEE_REQUIRED_CLAIMS.every((required) => passedClaim(claims, required))
}

export function teeScope({ claims, sellerConfig }: Pick<TeeEvidence, 'claims' | 'sellerConfig'>): TeeScope {
  if (!passedClaim(claims, TEE_PROVIDER_CLAIM)) return 'seller-node'
  // A verifier from before the upstreams claim lists none, and its provider claim is taken as it was then.
  if (!sellerConfig && !claims.some((claim) => claim.claim === TEE_UPSTREAMS_CLAIM)) return 'end-to-end'
  // The provider's claim covers one origin, so a seller with more upstreams is not end-to-end as a whole.
  const [origin, ...more] = claimedOrigins(claims)
  return origin && more.length === 0 && (!sellerConfig || claimsEveryUpstream({ claims, sellerConfig })) ? 'end-to-end' : 'seller-node'
}

/** Whether the upstreams claim names exactly the origins of the returned config: a shortened list proves nothing about the rest. */
export function claimsEveryUpstream({ claims, sellerConfig }: { claims: readonly TeeClaim[]; sellerConfig: AttestedSellerConfig }): boolean {
  return sameOrigins(claimedOrigins(claims), configOrigins(attestedProviders(sellerConfig, DEFAULT_TEE_UPSTREAM_POLICY)))
}

/** The hosts a verified seller node forwards prompts to, as its attested config names them. */
export function teeUpstreams(evidence: Pick<TeeEvidence, 'claims'>): string[] {
  if (!passedClaim(evidence.claims, TEE_UPSTREAMS_CLAIM)) return []
  const detail = evidence.claims.find((claim) => claim.claim === TEE_UPSTREAMS_CLAIM)?.detail ?? ''
  const hosts = detail.split(',').flatMap((origin) => {
    try {
      return [new URL(origin.trim()).host]
    } catch {
      return []
    }
  })
  return [...new Set(hosts)]
}

export function isFreshSellerNodeEvidence(evidence: TeeEvidence | undefined, now = Date.now()): boolean {
  return evidence?.sellerNodeVerified === true && !evidence.checking
    && !evidence.unavailable && evidence.expiresAt > now
}

export function teeControlFileName(port: number): string {
  return `buyer-verification-${port}.json`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Validate and copy an untrusted `metadata.sellerConfig` payload from a verifier plugin.
 *
 * Caps enforced:
 * - `configJson`: non-empty JSON object string without repeated keys of at most `MAX_ATTESTED_CONFIG_JSON_LENGTH` (262,144) chars.
 * - `bodyInject`: optional non-empty string of at most `MAX_ATTESTED_BODY_INJECT_LENGTH` (8,192) chars.
 *   Oversized strings preserve `configJson`, omit `bodyInject`, and set `bodyInjectOmitted: true`.
 *
 * Never throws; returns `undefined` for malformed or oversized `configJson` without affecting `sellerNodeVerified`.
 */
export function parseAttestedSellerConfig(raw: unknown): AttestedSellerConfig | undefined {
  try {
    if (!isPlainObject(raw)) return undefined
    const platform = raw['platform']
    if (platform !== 'dstack' && platform !== 'confidential-space') return undefined

    const configJson = raw['configJson']
    if (typeof configJson !== 'string' || configJson.length === 0 || configJson.length > MAX_ATTESTED_CONFIG_JSON_LENGTH) {
      return undefined
    }
    const parsedConfig: unknown = parseStrictJson(configJson)
    if (!isPlainObject(parsedConfig)) return undefined

    const rawBodyInjectOmitted = raw['bodyInjectOmitted']
    if (rawBodyInjectOmitted !== undefined && typeof rawBodyInjectOmitted !== 'boolean') {
      return undefined
    }

    const rawBodyInject = raw['bodyInject']
    if (rawBodyInject !== undefined) {
      if (typeof rawBodyInject !== 'string' || rawBodyInject.length === 0) return undefined
      if (rawBodyInjectOmitted === true) return undefined
      if (rawBodyInject.length > MAX_ATTESTED_BODY_INJECT_LENGTH) {
        return { platform, configJson, bodyInjectOmitted: true }
      }
      return { platform, configJson, bodyInject: rawBodyInject }
    }
    if (rawBodyInjectOmitted === true) {
      return { platform, configJson, bodyInjectOmitted: true }
    }
    return { platform, configJson }
  } catch {
    return undefined
  }
}

/** Validate and copy an untrusted `metadata.teeFacts` payload; undefined for anything but a well-formed one. */
export function parseAttestedTeeFacts(raw: unknown): AttestedTeeFacts | undefined {
  if (!isPlainObject(raw) || raw['schemaVersion'] !== 1) return undefined
  const { nodeVerified, providerTeeVerified, providerFreshnessBound, providerMeasured, providerGpuCcStatus, providerOrigin, malformedPolicy } = raw
  if (typeof nodeVerified !== 'boolean' || typeof providerTeeVerified !== 'boolean'
    || typeof providerFreshnessBound !== 'boolean' || typeof providerMeasured !== 'boolean') return undefined
  if (providerGpuCcStatus !== 'passed' && providerGpuCcStatus !== 'failed' && providerGpuCcStatus !== 'absent') return undefined
  if (providerOrigin !== undefined && (typeof providerOrigin !== 'string' || httpsOrigin(providerOrigin) !== providerOrigin)) return undefined
  if (malformedPolicy !== undefined && typeof malformedPolicy !== 'boolean') return undefined
  return {
    schemaVersion: 1, nodeVerified, providerTeeVerified, providerFreshnessBound, providerMeasured, providerGpuCcStatus,
    ...(providerOrigin !== undefined ? { providerOrigin } : {}),
    ...(malformedPolicy !== undefined ? { malformedPolicy } : {}),
  }
}

/**
 * What a seller's attestation proves about where a prompt goes:
 * - `private`: the seller node and the model provider behind it both run measured confidential hardware.
 * - `sealed`: the seller node does, and it sends the prompt straight to upstreams the buyer's policy
 *   approves, which receive it in plaintext.
 * - `none`: anything else, including a genuine TEE that forwards to an unapproved host.
 *
 * Both are judged for the service asked for, by every upstream its requests can reach, fallbacks
 * included: `private` needs each of them to be the attested provider's origin. Without a service that
 * is every upstream of the seller. `teeScope` speaks for the whole seller instead.
 */
export type TeeTier = 'private' | 'sealed' | 'none'
/** The least a request accepts, ordered `none` < `sealed` < `private`. */
export type TeeRequirement = 'none' | 'sealed' | 'private'

const TEE_ORDER: Readonly<Record<TeeRequirement, number>> = { none: 0, sealed: 1, private: 2 }

export function isValidTeeRequirement(value: unknown): value is TeeRequirement {
  return value === 'none' || value === 'sealed' || value === 'private'
}

/** The TEE fields of a seller or an offer in the buyer's and the gateway's JSON. */
export interface TeeResponseFields {
  teeTier?: TeeTier
  teeUpstreams?: string[]
  teeDisclosures?: string[]
  teePlatform?: AttestedSellerConfig['platform']
}

/** Reads those fields from untrusted JSON; empty while the seller is not attested, or the sender is older than tiers. */
export function parseTeeResponseFields(row: Readonly<Record<string, unknown>>): TeeResponseFields {
  const { teeTier, teePlatform } = row
  if (!isValidTeeRequirement(teeTier)) return {}
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
  return {
    teeTier,
    teeUpstreams: strings(row['teeUpstreams']),
    teeDisclosures: strings(row['teeDisclosures']),
    ...(teePlatform === 'dstack' || teePlatform === 'confidential-space' ? { teePlatform } : {}),
  }
}

export function maxTeeRequirement(a: TeeRequirement, b: TeeRequirement): TeeRequirement {
  return TEE_ORDER[a] >= TEE_ORDER[b] ? a : b
}

/**
 * The one reading of `teeLevel` and `requireTee` together, in a routing policy or a request:
 * `requireTee` alone, from before there were levels, asks for `sealed`, and nothing lowers it.
 */
export function effectiveTeeLevel(asked: { requireTee?: unknown; teeLevel?: unknown } | null | undefined): TeeRequirement {
  return maxTeeRequirement(isValidTeeRequirement(asked?.teeLevel) ? asked.teeLevel : 'none', asked?.requireTee === true ? 'sealed' : 'none')
}

/**
 * The level a request asks for with its `x-antseed-require-tee` and `x-antseed-tee-level` headers.
 * `'invalid'` when the level is anything but `sealed` or `private`: the request must be refused,
 * since sending it on would ignore a protection it asked for.
 */
export function requestedTeeLevel(requireTeeHeader: string | undefined, teeLevelHeader: string | undefined): TeeRequirement | 'invalid' {
  if (teeLevelHeader !== undefined) {
    const level = teeLevelHeader.trim().toLowerCase()
    return level === 'sealed' || level === 'private' ? level : 'invalid'
  }
  const value = requireTeeHeader?.trim().toLowerCase()
  return value && value !== '0' && value !== 'false' ? 'sealed' : 'none'
}

export function teeTierSatisfies(tier: TeeTier, requirement: TeeRequirement): boolean {
  return TEE_ORDER[tier] >= TEE_ORDER[requirement]
}

function listedTeeTier(offer: object): TeeTier | undefined {
  const { teeTier } = offer as { teeTier?: unknown }
  return isValidTeeRequirement(teeTier) ? teeTier : undefined
}

/**
 * A listed offer and the stronger TEE ones inside it (`teeOffer`), each an offer of its own. Each must be of a
 * stronger tier than the one it is in, so there are at most three, whatever the sender's JSON says.
 */
export function teeOfferChain<Offer extends object>(
  offer: Offer,
  tierOf: (offer: Offer) => TeeTier | undefined = listedTeeTier,
): Offer[] {
  const offers = [offer]
  for (let last = offer; ; offers.push(last)) {
    const next = (last as { teeOffer?: unknown }).teeOffer
    if (!next || typeof next !== 'object' || Array.isArray(next)
      || teeTierSatisfies(tierOf(last) ?? 'none', tierOf(next as Offer) ?? 'none')) return offers
    last = next as Offer
  }
}

/** Of a seller's listed offer and the ones inside it, the one a request for this TEE level gets: its cheapest that meets it. */
export function teeOfferAt<Offer extends object>(
  offer: Offer | undefined,
  level: TeeRequirement,
  tierOf: (offer: Offer) => TeeTier | undefined = listedTeeTier,
): Offer | undefined {
  return offer && teeOfferChain(offer, tierOf).find((entry) => teeTierSatisfies(tierOf(entry) ?? 'none', level))
}

export type TeeDestinationClass = 'first_party_lab' | 'managed_cloud' | 'intermediary' | 'tee_provider' | 'unapproved'

/** One place a seller's attested config can send a request. */
export interface TeeDestination {
  /** https origin; empty when the config names no usable address. */
  origin: string
  host: string
  label?: string
  plugin: string
  /** The provider's name in the seller config. */
  provider: string
  destinationClass: TeeDestinationClass
  approved: boolean
  fallback?: boolean
}

export type TeeDisclosure =
  | 'upstream_receives_plaintext'
  | 'managed_cloud_account_logging_possible'
  | 'unapproved_upstream'
  | 'upstream_storage_enabled'
  | 'provider_freshness_unverified'
  | 'provider_image_unmeasured'
  | 'provider_gpu_cc_failed'
  | 'seller_config_missing'
  | 'malformed_policy'
  | 'multiple_upstreams'

/** Which upstreams a buyer accepts behind a sealed seller. */
export interface TeeUpstreamPolicy {
  version: number
  /** Exact lowercase hosts, with the name shown for each. */
  allowedCommercialHosts: Readonly<Record<string, string>>
  /** Vertex AI and Bedrock: the seller's own cloud account can log every request, so off unless opted in. */
  allowManagedCloud: boolean
  /** Further exact https origins. */
  extraApprovedOrigins?: readonly string[]
}

export const DEFAULT_TEE_UPSTREAM_POLICY: TeeUpstreamPolicy = Object.freeze({
  version: 1,
  allowedCommercialHosts: Object.freeze({
    'api.anthropic.com': 'Anthropic',
    'api.openai.com': 'OpenAI',
    'generativelanguage.googleapis.com': 'Google Gemini',
    'api.x.ai': 'xAI',
    'api.mistral.ai': 'Mistral',
    'api.cohere.com': 'Cohere',
    'api.deepseek.com': 'DeepSeek',
    'api.venice.ai': 'Venice.ai',
    'openrouter.ai': 'OpenRouter',
  }),
  allowManagedCloud: false,
})

const MANAGED_CLOUDS: readonly { label: string; host: RegExp }[] = [
  { label: 'Google Vertex AI', host: /^(?:[a-z]+-[a-z]+[0-9]+|global)-aiplatform\.googleapis\.com$/ },
  { label: 'AWS Bedrock', host: /^bedrock-runtime\.[a-z]{2}(?:-[a-z]+)+-\d+\.amazonaws\.com$/ },
]

/** Hosts that pass prompts on to other parties; only named so they are described as such. */
const INTERMEDIARY_HOSTS: ReadonlySet<string> = new Set([
  'together.xyz', 'api.together.xyz', 'api.typesafe.ai', 'dashscope-intl.aliyuncs.com',
])

/** Approved hosts that serve other labs' models, so their own terms apply and never a lab's. */
const APPROVED_PLATFORM_HOSTS: ReadonlySet<string> = new Set(['api.venice.ai', 'openrouter.ai'])

/**
 * The plugins a TEE seller may run and where each sends prompts when its config names no `baseUrl`.
 * Mirrors `packages/antseed-verifier/src/tee-provider-plugins.json` (checked by `tee-status.test.ts`).
 * Every other plugin is unapproved, the consumer-login ones (`claude-oauth`, `claude-code`,
 * `openai-responses`) included.
 */
export const TEE_PLUGIN_DEFAULT_URLS: Readonly<Record<string, string>> = Object.freeze({
  openai: 'https://api.openai.com',
  anthropic: 'https://api.anthropic.com',
  typesafe: 'https://api.typesafe.ai',
  'venice-video': 'https://api.venice.ai',
  'alibaba-video': 'https://dashscope-intl.aliyuncs.com',
})

/** The origin of an https URL without credentials, else undefined. */
function httpsOrigin(raw: string): string | undefined {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : undefined
  } catch {
    return undefined
  }
}

/** A public DNS name in plain ASCII on the default https port, as written: no address, local name, trailing dot or punycode. */
function publicHttpsHost(raw: string): string | undefined {
  const origin = httpsOrigin(raw)
  // Compare with the text itself, since URL parsing repairs a lot (backslashes, tabs, wide characters).
  const written = /^https:\/\/([a-z0-9.-]+)(?::443)?(?:[/?#]|$)/i.exec(raw)?.[1]?.toLowerCase()
  if (!origin || !written || origin !== `https://${written}`) return undefined
  const labels = written.split('.')
  if (labels.length < 2 || labels.some((label) => label === '' || label.startsWith('xn--')) || /^[\d.]+$/.test(written)) return undefined
  const last = labels[labels.length - 1]
  return last === 'local' || last === 'internal' || last === 'localhost' ? undefined : written
}

function classifyDestination(url: string | undefined, plugin: string, policy: TeeUpstreamPolicy): Pick<TeeDestination, 'origin' | 'host' | 'label' | 'destinationClass' | 'approved'> {
  const origin = url === undefined ? undefined : httpsOrigin(url)
  if (url === undefined || origin === undefined) return { origin: '', host: 'unknown', destinationClass: 'unapproved', approved: false }
  const base = { origin, host: new URL(origin).host }
  const knownPlugin = Object.hasOwn(TEE_PLUGIN_DEFAULT_URLS, plugin)
  const host = publicHttpsHost(url)
  if (host === undefined) return { ...base, destinationClass: 'unapproved', approved: false }
  if (Object.hasOwn(policy.allowedCommercialHosts, host)) {
    const approvedClass = APPROVED_PLATFORM_HOSTS.has(host) ? 'intermediary' : 'first_party_lab'
    return { ...base, label: policy.allowedCommercialHosts[host]!, destinationClass: knownPlugin ? approvedClass : 'unapproved', approved: knownPlugin }
  }
  const extra = knownPlugin && policy.extraApprovedOrigins?.includes(origin) === true
  const cloud = MANAGED_CLOUDS.find((entry) => entry.host.test(host))
  if (cloud) return { ...base, label: cloud.label, destinationClass: 'managed_cloud', approved: knownPlugin && (policy.allowManagedCloud || extra) }
  // An origin the buyer added itself is accepted without a claim that it is the model's own lab.
  return { ...base, destinationClass: extra || INTERMEDIARY_HOSTS.has(host) || APPROVED_PLATFORM_HOSTS.has(host) ? 'intermediary' : 'unapproved', approved: extra }
}

export interface TeeServiceRef {
  /** The provider as the seller announces it: its plugin's name, or an opaque ID. */
  provider?: string | null
  serviceId?: string | null
}

const normalizedServiceId = (id: string): string => id.trim().toLowerCase()

/**
 * Whether a provider entry can serve `serviceId`: `exact` when it does under that very id. The
 * seller hands its plugin the ids joined by commas, so one key can name several services. A
 * provider without a service list is counted in, since nothing rules it out.
 */
function servesService(provider: Record<string, unknown>, serviceId: string): 'exact' | 'similar' | null {
  const services = provider['services']
  if (!isPlainObject(services) || Object.keys(services).length === 0) return 'exact'
  let match: 'similar' | null = null
  for (const [key, service] of Object.entries(services)) {
    if (isPlainObject(service) && service['enabled'] === false) continue
    for (const id of key.split(',')) {
      if (id.trim() === serviceId.trim()) return 'exact'
      if (normalizedServiceId(id) === normalizedServiceId(serviceId)) match = 'similar'
    }
  }
  return match
}

/** Whether a fallback upstream can serve the service: without its own list it serves them all. */
function fallbackServes(fallback: Record<string, unknown>, serviceId: string | undefined): boolean {
  const services = fallback['services']
  if (serviceId === undefined || !isPlainObject(services)) return true
  return Object.keys(services).some((key) => normalizedServiceId(key) === normalizedServiceId(serviceId))
}

function pluginName(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().replace(/^@antseed\/provider-/, '') : ''
}

/** One provider of a seller's attested config, with every destination it can send to. */
interface AttestedProvider {
  entry: Record<string, unknown>
  plugin: string
  primary: TeeDestination
  fallbacks: { entry: Record<string, unknown>; destination: TeeDestination }[]
}

/** Every provider of the attested config; empty when the config is unreadable. */
function attestedProviders(sellerConfig: AttestedSellerConfig, policy: TeeUpstreamPolicy): AttestedProvider[] {
  let config: unknown
  try {
    config = parseStrictJson(sellerConfig.configJson)
  } catch {
    return []
  }
  const seller = isPlainObject(config) ? config['seller'] : undefined
  const providers = isPlainObject(seller) ? seller['providers'] : undefined
  if (!isPlainObject(providers)) return []
  return Object.entries(providers).map(([name, value]): AttestedProvider => {
    const entry = isPlainObject(value) ? value : {}
    const plugin = pluginName(entry['plugin'])
    const destination = (url: unknown, fallback: boolean): TeeDestination => ({
      ...classifyDestination(typeof url === 'string' ? url : undefined, plugin, policy),
      plugin,
      provider: name,
      ...(fallback ? { fallback } : {}),
    })
    const defaultUrl = Object.hasOwn(TEE_PLUGIN_DEFAULT_URLS, plugin) ? TEE_PLUGIN_DEFAULT_URLS[plugin] : undefined
    const fallbacks = entry['fallbackUpstreams'] ?? []
    return {
      entry,
      plugin,
      primary: destination(entry['baseUrl'] ?? defaultUrl, false),
      // Anything but a list of upstreams is an upstream nobody can name.
      fallbacks: (Array.isArray(fallbacks) ? fallbacks : [undefined])
        .map((fallback: unknown) => (isPlainObject(fallback) ? fallback : {}))
        .map((fallback) => ({ entry: fallback, destination: destination(fallback['baseUrl'], true) })),
    }
  })
}

/** Those providers that could take a request for this service (see `resolveAttestedDestinations`). */
function servingProviders(providers: readonly AttestedProvider[], { provider, serviceId }: TeeServiceRef): AttestedProvider[] {
  const matches = providers.map((candidate) => ({ candidate, match: serviceId?.trim() ? servesService(candidate.entry, serviceId) : 'exact' }))
  const exact = matches.filter(({ match }) => match === 'exact')
  const serving = (exact.length > 0 ? exact : matches.filter(({ match }) => match !== null)).map(({ candidate }) => candidate)
  const wanted = provider?.trim().toLowerCase()
  const named = wanted ? serving.filter((candidate) => candidate.plugin.toLowerCase() === wanted) : []
  return named.length > 0 ? named : serving
}

/** One upstream a request can reach: its provider's entry and, for a fallback, the fallback's own. */
interface ReachableUpstream {
  entry: Record<string, unknown>
  fallback?: Record<string, unknown>
  destination: TeeDestination
}

/** The upstreams of those providers a request for this service can reach. */
function reachableUpstreams(providers: readonly AttestedProvider[], ref: TeeServiceRef): ReachableUpstream[] {
  const service = ref.serviceId?.trim() ? ref.serviceId : undefined
  return servingProviders(providers, ref).flatMap(({ entry, primary, fallbacks }) => [
    { entry, destination: primary },
    ...fallbacks.filter((fallback) => fallbackServes(fallback.entry, service)).map((fallback) => ({ entry, fallback: fallback.entry, destination: fallback.destination })),
  ])
}

/**
 * Every destination a request can reach under a seller's attested config: the primary upstream and
 * all its fallbacks, of every provider that could take the request. Without a `serviceId` that is
 * every provider. Empty when the config is unreadable or serves no such service.
 *
 * A seller matches the announced provider name first and, when it serves no such service, falls back
 * to any provider that does. So the name narrows the list only when a serving provider's plugin has it.
 */
export function resolveAttestedDestinations(
  sellerConfig: AttestedSellerConfig,
  { provider, serviceId, policy = DEFAULT_TEE_UPSTREAM_POLICY }: TeeServiceRef & { policy?: TeeUpstreamPolicy } = {},
): TeeDestination[] {
  return reachableUpstreams(attestedProviders(sellerConfig, policy), { provider, serviceId }).map(({ destination }) => destination)
}

/** The models a `services` map sends `id` on as, looked up as the seller's relay does: the whole key, whatever its case. */
function upstreamModelsOf(services: unknown, id: string, skipDisabled = false): string[] {
  if (!isPlainObject(services)) return []
  return Object.entries(services).flatMap(([key, service]) => {
    if (skipDisabled && isPlainObject(service) && service['enabled'] === false) return []
    const model = isPlainObject(service) && normalizedServiceId(key) === id ? service['upstreamModel'] : undefined
    return typeof model === 'string' && model.trim() ? [model] : []
  })
}

/** The enabled service ids a `services` map names, normalized. */
function enabledServiceIds(services: unknown): string[] {
  if (!isPlainObject(services)) return []
  return Object.entries(services)
    .filter(([, service]) => !(isPlainObject(service) && service['enabled'] === false))
    .flatMap(([key]) => key.split(',').map(normalizedServiceId))
}

/** Venice's switches for handing the request to a search service: only off is accepted. */
const WEB_ACCESS_SWITCHES: ReadonlySet<string> = new Set(['enable_web_search', 'enable_web_scraping'])

/** Whether an OpenRouter model id carries the variant that hands the prompt to a web search service. */
const isOnlineVariant = (model: string): boolean =>
  model.split(':').slice(1).some((variant) => variant.trim().toLowerCase() === 'online')

/** Whether a Venice model id turns web access on in the options after its name, such as `model:enable_web_search=on&other=1`. */
const hasWebAccessOption = (model: string): boolean =>
  model.split(':').slice(1).some((options) => [...new URLSearchParams(options)].some(([name, value]) =>
    WEB_ACCESS_SWITCHES.has(name.trim().toLowerCase()) && !['off', 'false'].includes(value.trim().toLowerCase())))

/** The platforms where a model id alone can hand the prompt on to the web, and how it says so. */
const WEB_MODEL_PLATFORMS: readonly { domain: string; reachesWeb: (model: string) => boolean; reason: (model: string) => string }[] = [
  { domain: 'openrouter.ai', reachesWeb: isOnlineVariant, reason: (model) => `OpenRouter hands prompts for "${model}" to a web search service` },
  { domain: 'venice.ai', reachesWeb: hasWebAccessOption, reason: (model) => `the model "${model}" turns on Venice.ai's web search or scraping` },
]

/** The models a seller injects into every request. */
function injectedModelsOf(injected: Record<string, unknown> | undefined): string[] {
  return [injected?.['model'], ...(Array.isArray(injected?.['models']) ? injected['models'] : [])].filter((model): model is string => typeof model === 'string')
}

/**
 * Why a request that can reach these upstreams may go out on a model that hands it to the web, if one
 * does. The model is resolved as the seller's relay does it: the service's id, its `upstreamModel`, a
 * fallback's own one over that. What the seller injects into every request counts next to it, since
 * media requests go out without it.
 */
function webModelReason(upstreams: readonly ReachableUpstream[], serviceId: string | null | undefined, injectedModels: readonly string[]): string | undefined {
  for (const { entry, fallback, destination: { host } } of upstreams) {
    const platform = WEB_MODEL_PLATFORMS.find(({ domain }) => host === domain || host.endsWith(`.${domain}`))
    if (!platform) continue
    const services = entry['services']
    const listed = enabledServiceIds(services)
    const ids = serviceId?.trim() ? [normalizedServiceId(serviceId)] : listed.length > 0 ? listed : enabledServiceIds(fallback?.['services'])
    const models = ids.filter((id) => !fallback || fallbackServes(fallback, id)).flatMap((id) => {
      const own = upstreamModelsOf(fallback?.['services'], id)
      const aliases = own.length > 0 ? own : upstreamModelsOf(services, id, true)
      return aliases.length > 0 ? aliases : [id]
    })
    const model = [...models, ...injectedModels].find(platform.reachesWeb)
    if (model !== undefined) return platform.reason(model)
  }
  return undefined
}

/**
 * Request fields a seller may not add: ones that identify or track the caller, ones that keep the
 * conversation at the upstream or tie it to another, and ones that let the upstream hand it to a
 * search service or a server the seller names.
 */
const FORBIDDEN_INJECTED_KEYS: ReadonlySet<string> = new Set([
  'metadata', 'user', 'safety_identifier', 'prompt_cache_key',
  'previous_response_id', 'conversation', 'background',
  'tools', 'mcp_servers', 'web_search_options', 'search_parameters', 'plugins',
])

/**
 * Whether the request fields a seller adds to every OpenAI request keep the upstream from storing or
 * tracking it, with those fields, read, when they do.
 */
export function inspectAttestedBodyInject(
  sellerConfig: Pick<AttestedSellerConfig, 'bodyInject' | 'bodyInjectOmitted'>,
): { ok: true; injected?: Record<string, unknown> } | { ok: false; disclosure: 'upstream_storage_enabled'; reason: string } {
  const refuse = (reason: string) => ({ ok: false as const, disclosure: 'upstream_storage_enabled' as const, reason })
  if (sellerConfig.bodyInjectOmitted === true) return refuse('the seller adds request fields too long to check')
  if (sellerConfig.bodyInject === undefined) return { ok: true }
  let injected: unknown
  try {
    injected = parseStrictJson(sellerConfig.bodyInject)
  } catch {
    return refuse('the seller adds request fields that are not valid JSON')
  }
  if (!isPlainObject(injected)) return refuse('the seller adds request fields that are not a JSON object')
  const pending: unknown[] = [injected]
  while (pending.length > 0) {
    const value = pending.pop()
    if (Array.isArray(value)) {
      pending.push(...value)
      continue
    }
    if (!isPlainObject(value)) continue
    for (const [key, item] of Object.entries(value)) {
      if (key === 'store' && item !== false) return refuse('the seller asks the upstream to store requests')
      if (FORBIDDEN_INJECTED_KEYS.has(key)) return refuse(`the seller adds "${key}" to every request`)
      if (WEB_ACCESS_SWITCHES.has(key) && item !== false && item !== 'off') return refuse(`the seller sets "${key}" on every request`)
      pending.push(item)
    }
  }
  return { ok: true, injected }
}

export interface TeeTechnicalProof {
  verifierId?: string
  verifierVersion?: string
  platform?: AttestedSellerConfig['platform']
  checkedAt?: number
  expiresAt?: number
  policyVersion: number
  sellerNodeVerified: boolean
  providerTeeVerified: boolean
  providerFreshnessBound: boolean
  providerMeasured: boolean
  providerGpuCcStatus: AttestedTeeFacts['providerGpuCcStatus']
  providerOrigin?: string
  claims: TeeClaim[]
}

export interface TeeClassification {
  tier: TeeTier
  scope: 'e2e_tee_confidential' | 'sealed_upstream' | 'none'
  platform?: AttestedSellerConfig['platform']
  destinations: TeeDestination[]
  upstreamHosts: string[]
  disclosures: TeeDisclosure[]
  /** Whether the evidence earns a tier at all; a genuine seller node alone does not. */
  verified: boolean
  /** Why the tier is `none`. */
  reason?: string
  technicalProof: TeeTechnicalProof
}

export interface ClassifyTeeOptions extends TeeServiceRef {
  now?: number
  policy?: TeeUpstreamPolicy
  /** For a verdict the caller has already found current. */
  ignoreExpiry?: boolean
}

function configOrigins(providers: readonly AttestedProvider[]): Set<string> {
  return new Set(reachableUpstreams(providers, {}).map(({ destination }) => destination.origin))
}

function sameOrigins(claimed: readonly string[], configured: ReadonlySet<string>): boolean {
  return claimed.length > 0 && new Set(claimed).size === configured.size && claimed.every((origin) => configured.has(origin))
}

/** The https origins the upstreams claim lists, as written. */
function claimedOrigins(claims: readonly TeeClaim[]): string[] {
  if (!passedClaim(claims, TEE_UPSTREAMS_CLAIM)) return []
  return claims.filter((claim) => claim.claim === TEE_UPSTREAMS_CLAIM)
    .flatMap((claim) => (claim.detail ?? '').split(',').map((origin) => origin.trim()))
}

/**
 * The one place a TEE tier is decided, for routing and display alike. It fails closed: a tier needs
 * the claims and the typed facts to agree, so neither can raise what the other shows.
 *
 * A verifier released before the typed facts sends none. Its evidence can still earn `sealed`, which
 * rests on its passed claims and the attested config alone, so buyers keep working while verifiers
 * update. `private` always needs the facts. Facts that are present and deny the node
 * (`nodeVerified: false`) fail closed whatever the claims say.
 *
 * Both tiers look at every upstream the service's requests can reach, and need the upstreams claim to
 * name them and no origin the returned config lacks. `private` needs it to name that config's every origin.
 */
export function classifyTeeEvidence(evidence: TeeEvidence | null | undefined, options: ClassifyTeeOptions = {}): TeeClassification {
  return prepareTeeEvidence(evidence, options)(options, options.now)
}

/** Judges one service of the seller the evidence is about; `now` decides whether the evidence is still in date. */
export type TeeEvidenceClassifier = (service?: TeeServiceRef, now?: number) => TeeClassification

/**
 * `classifyTeeEvidence` for many services of one seller: the attested config is read once, on first
 * use, and each call only looks at the service. Every classification is a copy of its own, so
 * changing one never changes a later verdict.
 */
export function prepareTeeEvidence(
  evidence: TeeEvidence | null | undefined,
  { policy = DEFAULT_TEE_UPSTREAM_POLICY, ignoreExpiry = false }: Pick<ClassifyTeeOptions, 'policy' | 'ignoreExpiry'> = {},
): TeeEvidenceClassifier {
  const claims = evidence?.claims ?? []
  const facts = evidence?.teeFacts
  const platform = evidence?.sellerConfig?.platform
  const technicalProof: TeeTechnicalProof = {
    ...(evidence ? { verifierId: evidence.verifierId, checkedAt: evidence.checkedAt, expiresAt: evidence.expiresAt } : {}),
    ...(evidence?.verifierVersion ? { verifierVersion: evidence.verifierVersion } : {}),
    ...(platform ? { platform } : {}),
    policyVersion: policy.version,
    sellerNodeVerified: evidence?.sellerNodeVerified === true && passedSellerNodeClaims(claims),
    providerTeeVerified: facts?.providerTeeVerified === true && passedClaim(claims, TEE_PROVIDER_CLAIM),
    providerFreshnessBound: facts?.providerFreshnessBound === true,
    providerMeasured: facts?.providerMeasured === true && passedClaim(claims, TEE_PROVIDER_MEASURED_CLAIM),
    providerGpuCcStatus: facts?.providerGpuCcStatus ?? 'absent',
    ...(facts?.providerOrigin ? { providerOrigin: facts.providerOrigin } : {}),
    claims: claims.map((claim) => ({ ...claim })),
  }
  const result = (tier: TeeTier, destinations: TeeDestination[], disclosures: TeeDisclosure[], reason?: string): TeeClassification => ({
    tier,
    scope: tier === 'private' ? 'e2e_tee_confidential' : tier === 'sealed' ? 'sealed_upstream' : 'none',
    ...(platform ? { platform } : {}),
    destinations: destinations.map((destination) => ({ ...destination })),
    upstreamHosts: [...new Set(destinations.map((destination) => destination.host))],
    disclosures,
    verified: tier !== 'none',
    ...(reason !== undefined ? { reason } : {}),
    technicalProof: { ...technicalProof, claims: technicalProof.claims.map((claim) => ({ ...claim })) },
  })

  const claimed = claimedOrigins(claims)
  const readConfig = (sellerConfig: AttestedSellerConfig | undefined) => {
    const providers = sellerConfig ? attestedProviders(sellerConfig, policy) : []
    const inject = sellerConfig ? inspectAttestedBodyInject(sellerConfig) : undefined
    const everywhere = configOrigins(providers)
    return {
      providers,
      inject,
      injectedModels: inject?.ok ? injectedModelsOf(inject.injected) : [],
      // The claim lists every upstream of the measured config. One the whole returned config doesn't name
      // means that config is not the measured one; `private` also takes one it leaves out for a cut list.
      claimsOnlyConfigured: claimed.length > 0 && claimed.every((origin) => everywhere.has(origin)),
      claimsAllConfigured: sameOrigins(claimed, everywhere),
    }
  }
  let config: ReturnType<typeof readConfig> | undefined
  const gpuFailed = facts?.providerGpuCcStatus === 'failed' || claims.some((claim) => claim.claim === TEE_PROVIDER_GPU_CC_CLAIM && claim.ok !== true)
  // The one upstream that failure is about, where a verified quote names it. Otherwise it may be any of them.
  const gpuFailedOrigin = technicalProof.providerTeeVerified ? facts?.providerOrigin : undefined
  // Everything the provider's own TEE still lacks for `private`, when it brought one at all.
  const shortfalls: TeeDisclosure[] = passedClaim(claims, TEE_PROVIDER_CLAIM)
    ? [
        ...(technicalProof.providerFreshnessBound ? [] : ['provider_freshness_unverified'] as const),
        ...(technicalProof.providerMeasured ? [] : ['provider_image_unmeasured'] as const),
      ]
    : []

  return (service = {}, now = Date.now()) => {
    if (!evidence) return result('none', [], [], 'This seller has not been attested yet')
    if (evidence.checking) return result('none', [], [], 'The attestation check is still running')
    if (evidence.unavailable) return result('none', [], [], evidence.reason ?? 'The attestation check could not be completed')
    if (!technicalProof.sellerNodeVerified || facts?.nodeVerified === false) {
      return result('none', [], [], evidence.reason ?? 'The seller node\'s attestation did not pass')
    }
    if (!ignoreExpiry && !(evidence.expiresAt > now)) return result('none', [], [], 'The attestation is out of date')

    const { providers, inject, injectedModels, claimsOnlyConfigured, claimsAllConfigured } = config ??= readConfig(evidence.sellerConfig)
    const upstreams = reachableUpstreams(providers, service)
    const destinations = upstreams.map(({ destination }) => destination)
    if (facts?.malformedPolicy) {
      return result('none', destinations, ['malformed_policy'], 'This buyer\'s approved-measurement policy cannot be read')
    }
    if (gpuFailed && (gpuFailedOrigin === undefined || destinations.length === 0 || destinations.some(({ origin }) => origin === gpuFailedOrigin))) {
      return result('none', destinations, ['provider_gpu_cc_failed'], 'The model provider\'s GPU attestation did not pass')
    }
    if (!inject) return result('none', [], ['seller_config_missing'], 'The seller\'s attested config was not returned, so where it sends prompts is unknown')
    if (!inject.ok) return result('none', destinations, [inject.disclosure], `Not sealed: ${inject.reason}`)
    if (destinations.length === 0) return result('none', [], ['unapproved_upstream'], 'The seller\'s attested config names no upstream for this model')
    const webModel = webModelReason(upstreams, service.serviceId, injectedModels)
    if (webModel !== undefined) return result('none', destinations, ['upstream_storage_enabled'], `Not sealed: ${webModel}`)

    const origins = [...new Set(destinations.map((destination) => destination.origin))]
    const [origin] = origins
    const knownPlugins = destinations.every((destination) => Object.hasOwn(TEE_PLUGIN_DEFAULT_URLS, destination.plugin))
    const confirmed = claimsOnlyConfigured && origins.every((item) => claimed.includes(item))
    if (technicalProof.providerTeeVerified && shortfalls.length === 0 && knownPlugins && claimsAllConfigured
      && origins.length === 1 && origin !== '' && origin === facts?.providerOrigin) {
      return result('private', destinations.map((destination) => ({ ...destination, destinationClass: 'tee_provider', approved: true })), [])
    }
    const multiple: TeeDisclosure[] = origins.length > 1 ? ['multiple_upstreams'] : []
    // What the attested provider lacks says nothing of a service that goes elsewhere.
    const missing = facts?.providerOrigin !== undefined && origins.some((item) => item !== facts.providerOrigin) ? [] : shortfalls
    if (destinations.every((destination) => destination.approved)) {
      if (!confirmed) {
        return result('none', destinations, [...multiple, ...missing],
          'The seller\'s attestation does not confirm the upstreams its attested config names')
      }
      return result('sealed', destinations, [
        'upstream_receives_plaintext',
        ...(destinations.some((destination) => destination.destinationClass === 'managed_cloud') ? ['managed_cloud_account_logging_possible'] as const : []),
        ...multiple,
        ...missing,
      ])
    }
    const unapproved = [...new Set(destinations.filter((destination) => !destination.approved).map((destination) => destination.host))]
    return result('none', destinations, ['unapproved_upstream', ...multiple, ...missing],
      `The seller runs in a TEE but sends prompts to ${unapproved.join(', ')}, which is not an approved upstream`)
  }
}

export interface TeeBadge {
  label: 'Private (TEE)' | 'Sealed (TEE)' | null
  icon: 'lock' | 'shield' | null
  headline: string | null
  subtitle: string | null
  /** Plain statements of what was checked and what was not. */
  bullets: { title: string; detail: string }[]
  /** Where prompts go, in a few words; null when unknown. */
  upstreamSummary: string | null
  /** Why there is no badge. */
  reason?: string
  technicalProof?: TeeTechnicalProof
}

type SealedUpstreamKind = 'lab' | 'platform' | 'cloud' | 'custom'

const SEALED_TERMS: Readonly<Record<SealedUpstreamKind, (labels: string) => string>> = {
  lab: () => 'Lab terms apply',
  platform: (labels) => `${labels} terms apply`,
  cloud: () => 'Managed cloud terms apply',
  custom: () => 'Custom upstream policy',
}

/** What kind of approved upstream a sealed seller's host is, and its name; the host alone says so when the API sent no class. */
function sealedUpstream(host: string, destination: TeeDestination | undefined): { kind: SealedUpstreamKind; label: string } {
  const known = Object.hasOwn(DEFAULT_TEE_UPSTREAM_POLICY.allowedCommercialHosts, host) ? DEFAULT_TEE_UPSTREAM_POLICY.allowedCommercialHosts[host] : undefined
  if (APPROVED_PLATFORM_HOSTS.has(host)) return { kind: 'platform', label: destination?.label ?? known ?? host }
  const cloud = MANAGED_CLOUDS.find((entry) => entry.host.test(host))
  const byHost: SealedUpstreamKind = known ? 'lab' : cloud ? 'cloud' : 'custom'
  const kind = destination?.destinationClass === 'first_party_lab' ? 'lab' : destination?.destinationClass === 'managed_cloud' ? 'cloud'
    : destination ? 'custom' : byHost
  return { kind, label: destination?.label ?? known ?? cloud?.label ?? host }
}

/** Words and icon for a classification. Display only: never decide anything by it. */
export function formatTeeBadge(
  classification: Pick<TeeClassification, 'tier' | 'upstreamHosts'> & Partial<Pick<TeeClassification, 'destinations' | 'reason' | 'technicalProof'>>,
): TeeBadge {
  const { tier, upstreamHosts, technicalProof } = classification
  const hosts = upstreamHosts.join(', ')
  const upstreamSummary = upstreamHosts.length === 0 ? null : `${upstreamHosts.length === 1 ? 'Direct to' : 'Routes to'} ${hosts}`
  const proof = technicalProof ? { technicalProof } : {}
  const seller = { title: 'Seller node isolated', detail: 'Running in verified confidential hardware (TEE)' }
  if (tier === 'private') {
    return {
      label: 'Private (TEE)', icon: 'lock', headline: 'Private (TEE)', subtitle: 'End-to-end confidential hardware',
      bullets: [
        seller,
        { title: 'Model provider isolated', detail: `${hosts || 'The provider'} also runs in confidential hardware, attested for this check` },
        { title: 'Approved software', detail: 'Seller and provider both match approved measurements' },
      ],
      upstreamSummary, ...proof,
    }
  }
  if (tier === 'sealed') {
    const upstreams = upstreamHosts.map((host) => sealedUpstream(host, classification.destinations?.find((destination) => destination.host === host)))
    const named = (['lab', 'platform', 'cloud', 'custom'] as const).flatMap((kind) => {
      const labels = [...new Set(upstreams.filter((upstream) => upstream.kind === kind).map((upstream) => upstream.label))].join(', ')
      return labels ? [{ kind, labels, terms: SEALED_TERMS[kind](labels) }] : []
    })
    const detail: Record<SealedUpstreamKind, (labels: string) => string> = {
      lab: (labels) => `${labels} receives plaintext under the seller’s API account; upstream logging and retention may apply`,
      platform: (labels) => `${labels} receives plaintext under the seller’s API account and may pass it on to whoever runs the model; logging and retention may apply at each`,
      cloud: (labels) => `${labels} receives plaintext. ${TEE_DISCLOSURE_TEXT.managed_cloud_account_logging_possible}`,
      custom: (labels) => `${labels} receives plaintext. It is an upstream this buyer approved, not a known model lab`,
    }
    return {
      label: 'Sealed (TEE)', icon: 'shield', headline: 'Sealed (TEE)',
      subtitle: [upstreamSummary ?? 'Approved upstream', ...(named.length > 0 ? named.map(({ terms }) => terms) : ['Upstream terms apply'])].join(' · '),
      bullets: [
        seller,
        { title: 'Verified upstream', detail: `${upstreamSummary ?? 'Approved upstream'} (no unapproved relay)` },
        ...(named.length > 0
          ? named.map(({ kind, labels, terms }) => ({ title: terms, detail: detail[kind](labels) }))
          : [{ title: 'Upstream terms apply', detail: 'The upstream receives plaintext under the seller’s API account; upstream logging and retention may apply' }]),
      ],
      upstreamSummary, ...proof,
    }
  }
  return {
    label: null, icon: null, headline: null, subtitle: null, bullets: [], upstreamSummary,
    reason: classification.reason ?? 'No current attestation earns a TEE badge', ...proof,
  }
}

const TEE_DISCLOSURE_TEXT: Readonly<Record<TeeDisclosure, string>> = {
  upstream_receives_plaintext: 'The upstream receives the prompt in plaintext',
  managed_cloud_account_logging_possible: 'The seller\u2019s own cloud account can log requests',
  unapproved_upstream: 'The seller sends prompts to an upstream that is not approved',
  upstream_storage_enabled: 'The seller\u2019s config lets the upstream store or track requests',
  provider_freshness_unverified: 'The model provider\u2019s attestation is not bound to this check',
  provider_image_unmeasured: 'The model provider\u2019s software matches no approved measurement',
  provider_gpu_cc_failed: 'The model provider\u2019s GPU attestation did not pass',
  seller_config_missing: 'The seller\u2019s attested config was not returned',
  malformed_policy: 'This buyer\u2019s approved-measurement policy cannot be read',
  multiple_upstreams: 'Prompts can go to more than one upstream',
}

/** The provider line of a sealed seller: its TEE may have been attested without earning `private`. */
function sealedProviderProof(disclosures: readonly string[]): string {
  const missing = [
    ...(disclosures.includes('provider_freshness_unverified') ? ['freshness'] : []),
    ...(disclosures.includes('provider_image_unmeasured') ? ['image measurement'] : []),
  ]
  return missing.length > 0 ? `Provider TEE attested, but ${missing.join('/')} unverified` : 'Not attested as confidential hardware'
}

/** The evidence behind a badge as label and value, for a "technical proof" drawer. Display only. */
export function teeProofRows(proof: {
  tier: TeeTier
  platform?: AttestedSellerConfig['platform'] | null
  upstreamHosts: readonly string[]
  /** Codes from the API; one this version doesn't know is shown as it is. */
  disclosures?: readonly string[]
}): { label: string; value: string }[] {
  if (proof.tier === 'none') return []
  const { platform, upstreamHosts, disclosures = [] } = proof
  return [
    { label: 'Seller node', value: 'Hardware attestation passed, bound to this seller' },
    ...(platform ? [{ label: 'Platform', value: platform === 'dstack' ? 'dstack' : 'Google Confidential Space' }] : []),
    ...(upstreamHosts.length > 0 ? [{ label: 'Upstream in the attested config', value: upstreamHosts.join(', ') }] : []),
    {
      label: 'Model provider',
      value: proof.tier === 'private' ? 'Hardware attestation passed, approved measurements' : sealedProviderProof(disclosures),
    },
    ...(disclosures.length > 0
      ? [{ label: 'Good to know', value: disclosures.map((code) => (Object.hasOwn(TEE_DISCLOSURE_TEXT, code) ? TEE_DISCLOSURE_TEXT[code as TeeDisclosure] : code)).join('. ') }]
      : []),
    {
      label: 'Freshness',
      value: `A badge can be up to ${TEE_BADGE_MAX_AGE_MS / 3_600_000} hours old. A request that requires this level is checked against evidence at most ${TEE_MAX_AGE_MS / 60_000} minutes old before it is sent`,
    },
  ]
}
