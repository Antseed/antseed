import teeProviderPlugins from './tee-provider-plugins.json' with { type: 'json' }

/**
 * The rules every approved TEE seller deployment follows, whatever runs it (dstack, Google
 * Confidential Space): the seller config is readable by the buyer and only sends prompts to the
 * upstreams it names, and the only hidden inputs are secrets that cannot redirect prompts.
 *
 * Seller config: only the settings listed in CONFIG_KEYS (anything that loads code, such as
 * seller.agentDir, which imports tool modules from the data volume, is rejected); each provider
 * uses a plugin listed in tee-provider-plugins.json, every upstream is https, and every path rewrite is a path on that upstream (the relay appends it to the base
 * URL, so a value like "@other.example/v1" would move the request to another host). The approved
 * images' relay refuses upstream redirects, so requests stay on these origins.
 */

/** One place a seller node forwards prompts to, read from its measured config. */
export interface SellerUpstream {
  /** The provider's name in the seller config. */
  provider: string
  plugin: string
  /** https origin, e.g. "https://api.openai.com". */
  origin: string
}

/** Literal environment variable holding extra JSON fields merged into OpenAI request bodies. */
export const BODY_INJECT_ENV = 'OPENAI_BODY_INJECT_JSON'
/** Defensive character-length caps matching `parseAttestedSellerConfig` in `@antseed/node/tee-status`. */
export const MAX_ATTESTED_CONFIG_JSON_LENGTH = 262_144
export const MAX_ATTESTED_BODY_INJECT_LENGTH = 8_192

/** Neutral seller config facts attested from a TEE deployment's measured config and literal env. */
export interface AttestedSellerConfig {
  platform: 'dstack' | 'confidential-space'
  /**
   * A fixed list of fields of the attested seller config, as JSON: per provider in `seller.providers`
   * its `plugin`, `baseUrl` (origin only, absent when not configured), `endpoint` (`protocol` and `url` a Chat Completions
   * question is sent on to, without a query; absent when it is not a known API path), `fallbackUpstreams` (`baseUrl` as origin,
   * `upstreamModel` per service) and `services` (`upstreamModel`, `imageEditModel`, `extraProtocols`, `enabled`).
   */
  configJson: string
  bodyInject?: string
  bodyInjectOmitted?: boolean
}

/** Verified seller-config output carried from platform checkers into `recordSellerNode`. */
export interface CheckedSellerConfig {
  upstreams: SellerUpstream[]
  configJson: string
  bodyInject?: string
}

/**
 * The provider plugins a TEE seller may use (tee-provider-plugins.json, which also decides the
 * image's plugins): each one's default upstream, and whether the config's baseUrl (and
 * fallbackUpstreams) changes it. Each sends buyer content only to that upstream. fal-video is
 * left out: it uploads buyer media to a storage host the storage service names at runtime, which
 * the config cannot show.
 */
const PLUGINS: Readonly<Record<string, { defaultUrl: string; baseUrl: boolean; fallbacks?: boolean }>> = teeProviderPlugins

const RPC_ENVS = ['ANTSEED_BASE_RPC_URL', 'ANTSEED_BASE_FALLBACK_RPC_URLS']

/**
 * Settings an operator may set in the open (the buyer reads them): the peer id, provider
 * attestation settings, the request-body fields the openai plugin adds (OPENAI_BODY_INJECT_JSON,
 * which cannot change where a request goes) and the Base RPC URLs (they never see a request;
 * URLs holding API keys belong in secrets, since buyers read open settings).
 */
const LITERAL_ENV_NAMES = new Set(['ANTSEED_TEE_PEER_ID', ...RPC_ENVS, BODY_INJECT_ENV])
const VERIFIER_PROVIDER_ENV = /^ANTSEED_VERIFIER_PROVIDER_[A-Z0-9_]+$/
export function isLiteralEnvName(name: string): boolean {
  return LITERAL_ENV_NAMES.has(name) || VERIFIER_PROVIDER_ENV.test(name)
}
/**
 * The only variable a TEE seller's alerts may read their Telegram bot token from: the CLI's
 * default (DEFAULT_TELEGRAM_TOKEN_ENV in apps/cli/src/seller-alerts/settings.ts). The alerts send
 * the token to Telegram, so letting the config name another variable could send an API key there.
 */
export const ALERTS_TOKEN_ENV = 'ANTSEED_ALERTS_TELEGRAM_TOKEN'
/** Secrets the CLI reads itself; any other hidden variable must be a provider API key the config names. */
const NODE_SECRETS = new Set(['ANTSEED_IDENTITY_HEX', ...RPC_ENVS, ALERTS_TOKEN_ENV])
const PROVIDER_API_KEY_ENV = /^[A-Z][A-Z0-9_]*_API_KEY$/
/** Names a hidden secret may have (checkHiddenSecrets narrows API keys to the ones the config names). */
export function isSecretEnvName(name: string): boolean {
  return NODE_SECRETS.has(name) || PROVIDER_API_KEY_ENV.test(name)
}
/** Prefixes of variables the CLI reads for its own settings (telemetry, payments, tunnels), never API keys. */
const RESERVED_ENV = /^(?:ANTSEED_|POSTHOG_|CDP_)/

/**
 * The seller config settings a TEE seller may use, by section. Each one only tunes the seller;
 * none loads code (seller.agentDir imports agent tool modules from disk, which no measurement
 * covers) or configures the buyer, verifier or relayer roles.
 */
const CONFIG_KEYS = {
  config: new Set(['identity', 'seller', 'payments', 'network', 'telemetry']),
  seller: new Set([
    'reserveFloor', 'maxConcurrentBuyers', 'providers', 'publicAddress', 'verifications', 'maxUploadBodyBytes', 'maxInFlightRequestBytes',
    'maxInboundConnections', 'maxInboundConnectionsPerIp', 'metadataRequestsPerIpPerMinute', 'announceProviderIds', 'inboundIdleTimeoutMs', 'verifiers', 'healthCheck', 'gasCheck', 'gasRefuel', 'freeTier',
    'alerts', 'restrictedCountries', 'freeUsage', 'buyerLimits',
  ]),
  provider: new Set(['plugin', 'baseUrl', 'apiKeyEnv', 'pathRewrite', 'fallbackUpstreams', 'defaults', 'services']),
  fallback: new Set(['baseUrl', 'apiKeyEnv', 'pathRewrite', 'services']),
} satisfies Readonly<Record<string, ReadonlySet<string>>>

function checkKeys(value: Obj, section: keyof typeof CONFIG_KEYS, where: string): void {
  const extra = Object.keys(value).filter((k) => !CONFIG_KEYS[section].has(k))
  check(extra.length === 0, `${where}${extra[0]} is not allowed in a TEE seller config`)
}

export type Obj = Record<string, unknown>
export const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

/** A deployment that breaks a rule; its message says which. */
export class RuleError extends Error {}
export function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw new RuleError(why)
}

export function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new RuleError(`${what} is not JSON`)
  }
}

/** A configured upstream URL, which must be https without credentials. */
function upstreamUrl(url: unknown, where: string): URL {
  check(typeof url === 'string', `${where} must be a URL`)
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new RuleError(`${where} is not a URL`)
  }
  check(u.protocol === 'https:' && !u.username && !u.password, `${where} must be an https URL without credentials`)
  return u
}

/** A path rewrite must keep requests on the upstream it belongs to. */
function checkPathRewrite(rewrite: unknown, baseUrl: URL, where: string): void {
  if (rewrite === undefined) return
  check(isObj(rewrite), `${where} pathRewrite must be a map`)
  const base = baseUrl.href.replace(/\/+$/, '')
  for (const [from, to] of Object.entries(rewrite)) {
    check(typeof to === 'string' && to.startsWith('/') && !to.startsWith('//'), `${where} pathRewrite for ${from} must be a path starting with one "/"`)
    check(upstreamUrl(base + to, `${where} pathRewrite for ${from}`).origin === baseUrl.origin, `${where} pathRewrite for ${from} leaves the upstream`)
  }
}

/** How a text plugin sends a Chat Completions question on: in which protocol, on which path, and whether `pathRewrite` changes it. */
const CHAT_ROUTES: Readonly<Record<string, { protocol: string; path: string; rewrites: boolean }>> = {
  openai: { protocol: 'openai-chat-completions', path: '/v1/chat/completions', rewrites: true },
  anthropic: { protocol: 'anthropic-messages', path: '/v1/messages', rewrites: false },
}
/** The words an API path is made of. Any other path is not returned: it may hold a secret. */
const API_PATH = /^(?:\/(?:anthropic|api|apps|beta|coding|compatible-mode|openai|paas|v\d{1,2}(?:beta)?))*\/(chat\/completions|messages)$/

/**
 * Where a checked provider sends a Chat Completions question on to, built as the relay does (`HttpRelay`). Undefined for
 * a plugin that takes none, and when the address has a query or a path that is not a known one of its protocol.
 */
export function chatEndpoint(provider: Obj): { protocol: string; url: string } | undefined {
  const plugin = String(provider['plugin']).replace(/^@antseed\/provider-/, '')
  const route = CHAT_ROUTES[plugin]
  if (!route) return undefined
  const rewrite = provider['pathRewrite']
  const path = (route.rewrites && isObj(rewrite) ? rewrite[route.path] : undefined) ?? route.path
  const base = String(provider['baseUrl'] ?? PLUGINS[plugin]!.defaultUrl).trim().replace(/\/+$/, '')
  const url = new URL(`${base}${String(path)}`)
  const operation = API_PATH.exec(url.pathname)?.[1]
  if (url.search || url.hash || !operation || !route.path.endsWith(`/${operation}`)) return undefined
  return { protocol: route.protocol, url: `${url.origin}${url.pathname}` }
}

/** Check a seller config; returns its upstreams and the API key variables it reads (apiKeyEnv). */
export function checkSellerConfig(config: unknown): { upstreams: SellerUpstream[]; apiKeyEnvs: Set<string> } {
  check(isObj(config), 'seller config must be an object')
  checkKeys(config, 'config', '')
  check(isObj(config['seller']), 'seller config has no seller section')
  checkKeys(config['seller'], 'seller', 'seller.')
  const alerts = config['seller']['alerts']
  const telegram = isObj(alerts) ? alerts['telegram'] : undefined
  const tokenEnv = isObj(telegram) ? telegram['botTokenEnv'] : undefined
  check(tokenEnv === undefined || tokenEnv === ALERTS_TOKEN_ENV, `seller.alerts.telegram.botTokenEnv must be ${ALERTS_TOKEN_ENV} or unset in a TEE seller config`)
  const providers = config['seller']['providers']
  check(isObj(providers) && Object.keys(providers).length > 0, 'seller config has no providers')
  const upstreams: SellerUpstream[] = []
  const apiKeyEnvs = new Set<string>()
  const keyEnv = (v: unknown): void => {
    if (typeof v === 'string') apiKeyEnvs.add(v)
  }
  for (const [provider, cfg] of Object.entries(providers)) {
    check(isObj(cfg) && typeof cfg['plugin'] === 'string', `provider ${provider} has no plugin`)
    checkKeys(cfg, 'provider', `provider ${provider} `)
    keyEnv(cfg['apiKeyEnv'])
    const plugin = cfg['plugin'].replace(/^@antseed\/provider-/, '')
    const spec = PLUGINS[plugin]
    check(spec, `provider ${provider} uses plugin "${cfg['plugin']}", which a TEE seller cannot use`)
    check(spec.baseUrl || cfg['baseUrl'] === undefined, `provider ${provider} sets a baseUrl its plugin ignores`)
    const baseUrl = upstreamUrl(cfg['baseUrl'] ?? spec.defaultUrl, `provider ${provider} baseUrl`)
    upstreams.push({ provider, plugin, origin: baseUrl.origin })
    checkPathRewrite(cfg['pathRewrite'], baseUrl, `provider ${provider}`)
    const fallbacks = cfg['fallbackUpstreams']
    if (fallbacks === undefined) continue
    check(spec.fallbacks && Array.isArray(fallbacks), `provider ${provider} fallbackUpstreams are not supported`)
    fallbacks.forEach((f, i) => {
      check(isObj(f), `provider ${provider} fallbackUpstreams[${i}] must be an object`)
      checkKeys(f, 'fallback', `provider ${provider} fallbackUpstreams[${i}] `)
      keyEnv(f['apiKeyEnv'])
      const where = `provider ${provider} fallbackUpstreams[${i}]`
      const fallbackUrl = upstreamUrl(f['baseUrl'], `${where}.baseUrl`)
      upstreams.push({ provider, plugin, origin: fallbackUrl.origin })
      // A fallback without its own rewrites uses the provider's, so check those against it too.
      checkPathRewrite(f['pathRewrite'] ?? cfg['pathRewrite'], fallbackUrl, where)
    })
  }
  return { upstreams, apiKeyEnvs }
}

/** Hidden secrets may only be the node's own secrets and the API keys the seller config names. */
export function checkHiddenSecrets(secrets: Iterable<string>, apiKeyEnvs: ReadonlySet<string>): void {
  for (const name of secrets) {
    check(NODE_SECRETS.has(name) || (PROVIDER_API_KEY_ENV.test(name) && apiKeyEnvs.has(name) && !RESERVED_ENV.test(name)), `environment ${name} is hidden but is not an API key the seller config names`)
  }
}
