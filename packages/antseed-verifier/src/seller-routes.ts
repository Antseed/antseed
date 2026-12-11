import { createHash } from 'node:crypto'
import { isObj, PLUGINS, type Obj } from './seller-config-rules.js'

/**
 * Where each service of a TEE seller sends its requests, and which model name it sends there, read
 * from the seller's measured config the way the seller reads it: the CLI's config loader (values
 * trimmed, malformed entries dropped), `seller start` (disabled services dropped, the provider block
 * turned into plugin settings), the provider plugin and its HTTP relay (alias maps keyed by the
 * trimmed, lowercased service id, fallback upstreams, path rewrites, the openai plugin's body
 * inject). The verifier cannot import that code, so this module repeats its reading rules.
 *
 * A mistake here is one-sided: a route the seller can take but this module does not list would let
 * a policy pass that should fail. So where the seller's reading is unclear, or where the seller
 * would refuse to start, it lists more routes, marks a route as never matching, or fails the
 * service or the whole config.
 */

export type RouteProblem = 'base-url' | 'path-rewrite' | 'body-inject-model' | 'body-inject-invalid' | 'unsupported-plugin'

/**
 * One place one service's requests can go, with what is sent there. A service lists each base URL,
 * model, rewrite map, inject and problem once: when two providers or upstreams produce the same
 * route, `provider`, `plugin` and `upstream` name the first of them, so they describe the route for
 * a reader and are not a list of who sends it.
 */
export interface SellerRoute {
  /** Provider name in the seller config. */
  provider: string
  /** 'openai', 'anthropic', ... (without the @antseed/provider- prefix). */
  plugin: string
  /** A number is the index in fallbackUpstreams. */
  upstream: 'primary' | number
  /**
   * Normalized, or '' when the configured base URL does not normalize: the rejected text may hold a
   * password or a token, so it is never copied here.
   */
  baseUrl: string
  upstreamModel: string
  /** {} when none. */
  pathRewrite: Record<string, string>
  /** canonicalJson of the inject object, or null. */
  bodyInject: string | null
  /** Set when this route can never match. */
  problem?: RouteProblem
}

export interface SellerRoutes {
  /** service key -> its routes; a key never maps to []. */
  byService: Map<string, SellerRoute[]>
  /** Service keys that cannot be read unambiguously. */
  ambiguous: Set<string>
  /** Set when the config cannot be modelled; every service then fails. */
  error?: string
  /** sha256 hex of configText. */
  configDigest: string
  /** sha256 hex of the OPENAI_BODY_INJECT_JSON text, or null when it is absent or empty. */
  injectDigest: string | null
}

/**
 * The plugins whose request path this module models. Any other plugin of tee-provider-plugins.json
 * builds or changes the upstream request in its own code, so its routes are marked
 * 'unsupported-plugin'; a plugin added to the table later is too, until it is modelled here.
 */
const MODELLED_PLUGINS: ReadonlySet<string> = new Set(['openai', 'anthropic', 'typesafe'])

const BODY_INJECT_ENV = 'OPENAI_BODY_INJECT_JSON'

/**
 * Plugin settings that change where a request goes or what model it names. `seller start` writes
 * them from the config, but a plugin reads one from the process environment when the CLI leaves it
 * unset (buildPluginConfig in apps/cli/src/plugins/loader.ts), so a config with no alias at all
 * would take its alias map from the environment. The seller rules allow none of them as a setting;
 * if one is set anyway, the routes cannot be read from the config.
 */
const ROUTE_ENVS = [
  'ANTSEED_ALLOWED_SERVICES',
  'ANTSEED_SERVICE_ALIAS_MAP_JSON',
  'ANTSEED_SERVICE_IMAGE_EDIT_MODEL_MAP_JSON',
  'ANTSEED_FALLBACK_UPSTREAMS_JSON',
  'OPENAI_BASE_URL',
  'OPENAI_PROVIDER_FLAVOR',
  'OPENAI_UPSTREAM_PROVIDER',
  'OPENAI_PATH_REWRITE_JSON',
  'TYPESAFE_BASE_URL',
]

/** The config cannot be modelled; the message becomes `SellerRoutes.error`. */
class ConfigError extends Error {}

const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/**
 * `text.replace(/\/+$/, '')`, the relay's own trim, in linear time: the regex retries from every
 * slash of a long run that does not end the text, which is quadratic in the run's length.
 */
function stripTrailingSlashes(text: string): string {
  let end = text.length
  while (end > 0 && text.charCodeAt(end - 1) === 0x2f) end--
  return text.slice(0, end)
}

/** The relay's own key for a service id: trimmed, lowercased. */
export function serviceKey(id: string): string {
  return id.trim().toLowerCase()
}

/**
 * A base URL as one string per upstream: https, no credentials, no query or fragment, the parser's
 * lowercase host, no default port, the path without trailing slashes. Used for seller base URLs and
 * for policy base URLs.
 *
 * The relay does not parse a base URL: it strips trailing slashes from the text and appends the
 * request path, and `fetch` parses the result. The parser also drops tabs and newlines anywhere and
 * reads `\` as `/`, so for some texts that differs from parsing first and stripping after. A base
 * URL is accepted only when the relay's arithmetic gives the same URL as the normalized form.
 *
 * An error gives the reason only, never the URL text, which may hold a password or a token; the
 * caller says where the URL came from.
 */
export function normalizeBaseUrl(raw: string): { url: string } | { error: string } {
  if (typeof raw !== 'string') return { error: 'is not a string' }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { error: 'is not a URL' }
  }
  if (parsed.protocol !== 'https:') return { error: 'is not an https URL' }
  if (parsed.username || parsed.password) return { error: 'has credentials' }
  // A bare `?` or `#` leaves search and hash empty, but the relay would append the path after it.
  if (/[?#]/.test(raw) || parsed.search || parsed.hash) return { error: 'has a query or fragment' }
  const url = parsed.origin + stripTrailingSlashes(parsed.pathname)
  let probe: URL
  try {
    probe = new URL(`${stripTrailingSlashes(raw)}/x`)
  } catch {
    return { error: 'does not take a path' }
  }
  if (probe.search || probe.hash || probe.origin + probe.pathname !== `${url}/x`) {
    return { error: 'reads differently once a path is appended' }
  }
  return { url }
}

/** JSON.stringify with object keys sorted at every level, arrays in order, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => (entry === undefined || typeof entry === 'function' ? 'null' : canonicalJson(entry))).join(',')}]`
  }
  if (isObj(value)) {
    const fields = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined && typeof value[key] !== 'function')
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    return `{${fields.join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** The openai plugin's body inject, read as `parseJsonObject` reads it: the same for every openai-plugin route. */
interface BodyInject {
  json: string | null
  problem?: 'body-inject-model' | 'body-inject-invalid'
}

function hasProtoKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasProtoKey)
  if (!isObj(value)) return false
  return Object.keys(value).some((key) => key === '__proto__' || hasProtoKey(value[key]))
}

function readBodyInject(raw: string | undefined): BodyInject {
  if (raw === undefined || raw === '') return { json: null }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { json: null, problem: 'body-inject-invalid' }
  }
  if (!isObj(parsed)) return { json: null, problem: 'body-inject-invalid' }
  // The relay merges with `out[key] = value`: a "__proto__" key sets a prototype, which is not sent,
  // at the top level always and further down only when the request has that object too. What is
  // sent then depends on the request, so such an inject never matches.
  if (hasProtoKey(parsed)) return { json: null, problem: 'body-inject-invalid' }
  // An empty object adds nothing (the plugin leaves injectJsonFields unset).
  if (Object.keys(parsed).length === 0) return { json: null }
  // The inject is merged over the body after the alias rewrite, so these replace the model sent.
  const setsModel = hasOwn(parsed, 'model') || hasOwn(parsed, 'service')
  return { json: canonicalJson(parsed), ...(setsModel ? { problem: 'body-inject-model' as const } : {}) }
}

/**
 * `true` when a service key would be read through the prototype of the plain objects the seller
 * keeps its maps in (`constructor`): the relay's alias lookup and the Venice edit model lookup
 * would then find a function where a Map would find nothing.
 */
const inheritedKey = (key: string): boolean => key in Object.prototype

/** A config key the loader writes with `out[key] = ...`, which sets a prototype for `__proto__` instead of a key. */
function checkKey(key: string, what: string): void {
  if (key === '__proto__') throw new ConfigError(`the config uses the key "__proto__" as ${what}`)
}

/**
 * The loader's check of a path rewrite map's keys (`normalizeStringMap` writes each with `out[key] = ...`).
 * JSON.parse keeps a "__proto__" key as an own key, so one lookup finds it, however large the map.
 */
function checkRewriteKeys(value: unknown, where: string): void {
  if (isObj(value) && hasOwn(value, '__proto__')) checkKey('__proto__', `a pathRewrite path of ${where}`)
}

/** The string entries of a rewrite map and their text (values trimmed with `trim`), counted up to `limit` + 1 entries. */
function rewriteSize(value: unknown, trim: boolean, limit: number): { entries: number; text: number } {
  const size = { entries: 0, text: 0 }
  if (!isObj(value)) return size
  for (const from of Object.keys(value)) {
    const to = value[from]
    if (typeof to !== 'string') continue
    size.entries++
    size.text += from.length + (trim ? to.trim().length : to.length)
    // Past the limit the config fails, so the rest of the map is not read.
    if (size.entries > limit) break
  }
  return size
}

/** A path rewrite map as the loader keeps it (`normalizeStringMap`): string values only. Read after its size passed the budget. */
function copyRewrite(value: unknown, trim: boolean): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isObj(value)) return out
  for (const from of Object.keys(value)) {
    const to = value[from]
    if (typeof to === 'string') out[from] = trim ? to.trim() : to
  }
  return out
}

/**
 * Whether each rewrite target stays a path on the base URL exactly as written: one leading `/`, and
 * nothing the URL parser would change (dot segments, encoded dots, backslashes, a fragment, spaces
 * it trims). Checked against the normalized base and against the relay's own arithmetic on the
 * configured text.
 */
function rewritesStayOnBase(rewrite: Record<string, string>, base: string, rawBase: string): boolean {
  const stripped = stripTrailingSlashes(rawBase)
  return Object.values(rewrite).every((to) => {
    if (!to.startsWith('/') || to.startsWith('//')) return false
    const expected = base + to
    for (const text of [expected, stripped + to]) {
      let url: URL
      try {
        url = new URL(text)
      } catch {
        return false
      }
      if (url.origin + url.pathname + url.search !== expected) return false
    }
    return true
  })
}

/** The openai plugin's `resolveFlavor` for a configured base URL (the flavor setting cannot be set, see ROUTE_ENVS). */
function openAiFlavor(configuredBaseUrl: string | undefined): 'generic' | 'openrouter' | 'venice' {
  if (!configuredBaseUrl) return 'generic'
  try {
    const host = new URL(configuredBaseUrl).hostname.toLowerCase()
    if (host.includes('openrouter.ai')) return 'openrouter'
    if (host === 'venice.ai' || host.endsWith('.venice.ai')) return 'venice'
  } catch {
    const lower = configuredBaseUrl.toLowerCase()
    if (lower.includes('openrouter.ai')) return 'openrouter'
    if (lower.includes('venice.ai')) return 'venice'
  }
  return 'generic'
}

/**
 * The most routes one config may produce: enabled services times the upstreams that serve them,
 * plus the Venice edit copies, over all providers, counted before any is built. A small config can
 * name thousands of services and thousands of fallbacks that serve them all; past this the
 * derivation fails instead of building the product.
 */
export const MAX_SELLER_ROUTES = 16_384

/**
 * The most path rewrite entries all upstreams of a config may carry together, counted before any
 * upstream is resolved. A fallback without a map of its own carries the provider's, and each entry
 * is parsed as a URL once per upstream, so thousands of fallbacks inheriting a large map are a product.
 */
export const MAX_UPSTREAM_REWRITES = 16_384

/**
 * The most text those entries may hold, in characters: per entry the upstream's base URL (parsed
 * with each target), its path and its target. A few entries on a very long base URL cost as much
 * as many on a short one.
 */
export const MAX_UPSTREAM_REWRITE_TEXT = 8 * 1024 * 1024

/** False for a string with an unpaired surrogate, which the relay's TextEncoder sends as U+FFFD. */
const wellFormed = (text: string): boolean => !/\p{Cs}/u.test(text)

/** One upstream of a provider, with everything about it that does not depend on the service. */
interface Upstream {
  upstream: 'primary' | number
  baseUrl: string
  /** Frozen, and shared by every route through this upstream. */
  pathRewrite: Readonly<Record<string, string>>
  bodyInject: string | null
  problem?: RouteProblem
  /** Base URL, rewrites, inject and problem as one string: routes through two upstreams with the same identity and model are one route. */
  identity: string
  /** This upstream's own model per service key (a fallback's `services.<id>.upstreamModel`). */
  models: ReadonlyMap<string, string>
}

function resolveUpstream(
  upstream: 'primary' | number,
  rawBase: string,
  rewrite: Record<string, string>,
  plugin: string,
  inject: BodyInject,
  models: ReadonlyMap<string, string>,
): Upstream {
  const normalized = normalizeBaseUrl(rawBase)
  // A base URL that does not normalize is never copied into a route: it may hold a password or a token.
  const baseUrl = 'url' in normalized ? normalized.url : ''
  let problem: RouteProblem | undefined
  if (!MODELLED_PLUGINS.has(plugin)) problem = 'unsupported-plugin'
  else if (!('url' in normalized)) problem = 'base-url'
  else if (!rewritesStayOnBase(rewrite, normalized.url, rawBase)) problem = 'path-rewrite'
  else if (plugin === 'openai' && inject.problem) problem = inject.problem
  const pathRewrite = Object.freeze(MODELLED_PLUGINS.has(plugin) ? { ...rewrite } : {})
  const bodyInject = plugin === 'openai' ? inject.json : null
  return {
    upstream,
    baseUrl,
    pathRewrite,
    bodyInject,
    ...(problem ? { problem } : {}),
    // One derivation has one inject, so whether the upstream carries it is enough, and its text is
    // not copied once per upstream. A rejected base URL keeps its own identity through its text,
    // which stays inside this module.
    identity: JSON.stringify(['url' in normalized ? baseUrl : { rejected: rawBase }, canonicalJson(pathRewrite), bodyInject !== null, problem ?? null]),
    models,
  }
}

class RouteTable {
  readonly byService = new Map<string, SellerRoute[]>()
  readonly ambiguous = new Set<string>()
  /** service key -> upstream identity -> models already listed. */
  private readonly seen = new Map<string, Map<string, Set<string>>>()

  /** Adds a route unless the service already has one with the same base URL, model, rewrites, inject and problem. */
  add(key: string, identity: string, route: SellerRoute): void {
    let byIdentity = this.seen.get(key)
    if (!byIdentity) {
      byIdentity = new Map()
      this.seen.set(key, byIdentity)
      this.byService.set(key, [])
    }
    let models = byIdentity.get(identity)
    if (!models) {
      models = new Set()
      byIdentity.set(identity, models)
    }
    if (models.has(route.upstreamModel)) return
    models.add(route.upstreamModel)
    this.byService.get(key)!.push(route)
  }
}

/** The service keys of `ids` that two ids share, and the ones read through a prototype. */
function markAmbiguous(ids: readonly string[], table: RouteTable): void {
  const seen = new Set<string>()
  for (const id of ids) {
    const key = serviceKey(id)
    if (key === '') continue
    if (seen.has(key) || inheritedKey(key)) table.ambiguous.add(key)
    seen.add(key)
  }
}

/** An enabled service of a provider, as `seller start` hands it to the plugin. */
interface PlannedService {
  key: string
  /** The model sent when the upstream has none of its own: the trimmed upstreamModel, else the trimmed id. */
  model: string
  /** The Venice edit model, or ''. */
  editModel: string
}

/** A started provider's upstreams, resolved. */
interface ResolvedUpstreams {
  /** Upstreams that serve every service, in order (the primary first). */
  open: Upstream[]
  /** Upstreams that serve only the keys they name, per key, in order. */
  restricted: Map<string, Upstream[]>
}

/** A started provider: its services, how many routes they make, and its upstreams once resolved. */
interface ProviderPlan {
  name: string
  plugin: string
  services: PlannedService[]
  /** Routes before duplicates are dropped. */
  routeCount: number
  /** Resolves the upstreams (two URL parses each); called only once every provider's routes are counted. */
  resolve: () => ResolvedUpstreams
}

/** A started provider as read, before any upstream is resolved. */
interface ProviderRead {
  /** The service ids the plugin announces: the enabled ids, trimmed, as it splits the CLI's list. */
  advertised: string[]
  /** Counts the routes, without resolving an upstream. */
  plan: () => ProviderPlan
}

/** The path rewrites every started provider's upstreams carry so far: entries, and text as MAX_UPSTREAM_REWRITE_TEXT counts it. */
interface RewriteBudget {
  entries: number
  text: number
}

/** The models of a fallback that names no services: one empty map, never written. */
const NO_MODELS: Map<string, string> = new Map()

/** A fallback upstream as read and checked, before its rewrites are copied. */
interface FallbackRead {
  index: number
  /** The fallback object of the config. */
  raw: Obj
  rawBase: string
  /** Service keys it serves; null serves every service. */
  serves: Set<string> | null
  models: Map<string, string>
  /** The keys of its `services` object, as written. */
  ids: string[]
}

/**
 * Reads one provider without resolving its upstreams, and charges its path rewrites to `budget`;
 * undefined when `seller start` would not start it.
 *
 * Within a provider, every check that can fail the config (a `__proto__` key included) runs in the
 * order the loader meets it, before the provider's rewrites are counted; an earlier provider's
 * rewrites can still exhaust the budget first. A rewrite map is then counted once however many upstreams carry it, and only up to the
 * entries the budget has left, and copied only once the budget holds: a map of a million entries
 * costs one pass of its keys, and a config over the budget fails without one copy.
 */
function readProvider(name: string, cfg: unknown, inject: BodyInject, table: RouteTable, budget: RewriteBudget): ProviderRead | undefined {
  checkKey(name, 'a provider name')
  // The loader drops a provider that is not an object or names no plugin.
  if (!isObj(cfg) || typeof cfg['plugin'] !== 'string' || cfg['plugin'].trim() === '') return undefined
  const pluginText = cfg['plugin'].trim()
  const plugin = pluginText.replace(/^@antseed\/provider-/, '')
  if (!hasOwn(PLUGINS, plugin)) throw new ConfigError(`provider ${name} uses plugin "${pluginText}", which a TEE seller cannot use`)
  const spec = PLUGINS[plugin]!

  // Services as the loader keeps them: object entries only, of an object `services`.
  const services: Array<[string, Obj]> = []
  for (const [id, service] of isObj(cfg['services']) ? Object.entries(cfg['services']) : []) {
    checkKey(id, `a service id of provider ${name}`)
    if (serviceKey(id) === '__proto__') throw new ConfigError(`provider ${name} has a service id that reads as "__proto__"`)
    if (isObj(service)) services.push([id, service])
  }

  checkRewriteKeys(cfg['pathRewrite'], `provider ${name}`)
  const fallbacks: FallbackRead[] = []
  const rawFallbacks = spec.fallbacks === true && Array.isArray(cfg['fallbackUpstreams']) ? cfg['fallbackUpstreams'] : []
  for (let index = 0; index < rawFallbacks.length; index++) {
    const fallback: unknown = rawFallbacks[index]
    if (!isObj(fallback)) continue
    const where = `provider ${name} fallbackUpstreams[${index}]`
    checkRewriteKeys(fallback['pathRewrite'], where)
    let serves: Set<string> | null = null
    let models: Map<string, string> = NO_MODELS
    const fallbackServices = fallback['services']
    const ids = isObj(fallbackServices) ? Object.keys(fallbackServices) : []
    if (isObj(fallbackServices)) {
      serves = new Set()
      models = new Map()
      for (const id of ids) {
        checkKey(id, `a service of ${where}`)
        const key = serviceKey(id)
        if (key === '__proto__') throw new ConfigError(`${where} has a service that reads as "__proto__"`)
        serves.add(key)
        const service = fallbackServices[id]
        const model = isObj(service) && typeof service['upstreamModel'] === 'string' ? service['upstreamModel'].trim() : ''
        // `seller start` keeps a fallback model only when it is not empty; the last of a key wins.
        if (model) models.set(key, model)
      }
    }
    const rawBase = typeof fallback['baseUrl'] === 'string' ? fallback['baseUrl'].trim() : ''
    fallbacks.push({ index, raw: fallback, rawBase, serves, models, ids })
  }

  // `seller start` drops disabled services; a provider left with none is not started.
  const enabled = services.filter(([, service]) => service['enabled'] !== false)
  if (enabled.length === 0) return undefined
  // Ids that share a key share one alias, disabled ones included: a fallback may name a disabled id.
  markAmbiguous(services.map(([id]) => id), table)
  // Keys of one fallback that share a service key share one entry of its alias map.
  for (const fallback of fallbacks) markAmbiguous(fallback.ids, table)
  // The services reach the plugin as one comma-separated list, which the plugin splits.
  const withComma = enabled.find(([id]) => id.includes(','))
  if (withComma) throw new ConfigError(`provider ${name} has a service id with a comma: ${JSON.stringify(withComma[0])}`)

  const configuredBase = spec.baseUrl && typeof cfg['baseUrl'] === 'string' && cfg['baseUrl'].trim() !== '' ? cfg['baseUrl'].trim() : undefined
  const rawBase = configuredBase ?? spec.defaultUrl

  // What resolving the upstreams will parse: per upstream, its map's entries, and their text with
  // the upstream's base URL once per entry. A fallback without rewrites of its own (none, or none
  // the loader keeps) carries the provider's map, which is counted once.
  let providerSize: { entries: number; text: number } | undefined
  const providerMapSize = () => (providerSize ??= rewriteSize(cfg['pathRewrite'], false, MAX_UPSTREAM_REWRITES - budget.entries))
  const charge = (size: { entries: number; text: number }, base: string): void => {
    budget.entries += size.entries
    budget.text += size.entries * base.length + size.text
    // Entries are checked per upstream, so a large map fails before the next upstream is read; text after the provider, as entries come first.
    if (budget.entries > MAX_UPSTREAM_REWRITES) throw new ConfigError(`the seller config's upstreams carry more than ${MAX_UPSTREAM_REWRITES} path rewrites`)
  }
  if (plugin === 'openai') charge(providerMapSize(), rawBase)
  const ownRewrite: boolean[] = []
  for (const fallback of fallbacks) {
    const own = rewriteSize(fallback.raw['pathRewrite'], true, MAX_UPSTREAM_REWRITES - budget.entries)
    ownRewrite.push(own.entries > 0)
    charge(own.entries > 0 ? own : providerMapSize(), fallback.rawBase)
  }
  if (budget.text > MAX_UPSTREAM_REWRITE_TEXT) {
    throw new ConfigError(`the seller config's upstreams carry more than ${MAX_UPSTREAM_REWRITE_TEXT} characters of path rewrites`)
  }

  // Within the budget: copy the maps the upstreams carry.
  let providerRewrite: Record<string, string> | undefined
  const providerMap = () => (providerRewrite ??= copyRewrite(cfg['pathRewrite'], false))
  const pathRewrite = plugin === 'openai' ? providerMap() : {}
  const fallbackSpecs: FallbackSpec[] = fallbacks.map((f, i) => ({
    index: f.index,
    rawBase: f.rawBase,
    pathRewrite: ownRewrite[i] ? copyRewrite(f.raw['pathRewrite'], true) : providerMap(),
    serves: f.serves,
    models: f.models,
  }))
  // The plugin trims each id of the list and drops empty ones.
  const advertised = enabled.map(([id]) => id.trim()).filter((id) => id !== '')
  return { advertised, plan: () => planUpstreams(name, plugin, configuredBase, rawBase, pathRewrite, fallbackSpecs, enabled, inject) }
}

interface FallbackSpec {
  index: number
  rawBase: string
  pathRewrite: Record<string, string>
  serves: Set<string> | null
  models: Map<string, string>
}

/**
 * Counts the routes of a provider's services, without resolving an upstream or building a route.
 * The count needs only which upstreams serve a key and whether the service sends an edit model, so
 * a config over MAX_SELLER_ROUTES fails before any upstream is resolved.
 */
function planUpstreams(
  name: string,
  plugin: string,
  configuredBase: string | undefined,
  rawBase: string,
  pathRewrite: Record<string, string>,
  fallbackSpecs: readonly FallbackSpec[],
  enabled: ReadonlyArray<[string, Obj]>,
  inject: BodyInject,
): ProviderPlan {
  // The primary and every fallback that names no services serve every key.
  let openCount = 1
  const restrictedCount = new Map<string, number>()
  // Keys whose model on some fallback is not well-formed Unicode.
  const malformed = new Set<string>()
  for (const f of fallbackSpecs) {
    if (!f.serves) {
      openCount++
      continue
    }
    for (const key of f.serves) restrictedCount.set(key, (restrictedCount.get(key) ?? 0) + 1)
    for (const [key, model] of f.models) if (!wellFormed(model)) malformed.add(key)
  }
  // On the Venice flavor an image edit is sent with the service's edit model, on every upstream.
  // The flavor parses the base URL, so it is read only for a service that names an edit model.
  let venice: boolean | undefined
  const isVenice = (): boolean => (venice ??= plugin === 'openai' && openAiFlavor(configuredBase) === 'venice')

  const planned: PlannedService[] = []
  let routeCount = 0
  for (const [id, service] of enabled) {
    const key = serviceKey(id)
    if (key === '') continue
    const alias = typeof service['upstreamModel'] === 'string' && service['upstreamModel'].trim() !== '' ? service['upstreamModel'].trim() : undefined
    const model = alias ?? id.trim()
    const rawEdit = typeof service['imageEditModel'] === 'string' ? service['imageEditModel'].trim() : ''
    const editModel = rawEdit !== '' && isVenice() ? rawEdit : ''
    // A multipart body is written with TextEncoder, which sends an unpaired surrogate as U+FFFD: the
    // model sent would not be the string a policy names. The primary always sends `model`.
    if (!wellFormed(model) || !wellFormed(editModel) || malformed.has(key)) {
      throw new ConfigError(`provider ${name} service ${JSON.stringify(id)} sends a model name that is not well-formed Unicode`)
    }
    planned.push({ key, model, editModel })
    routeCount += (openCount + (restrictedCount.get(key) ?? 0)) * (editModel ? 2 : 1)
  }

  const resolve = (): ResolvedUpstreams => {
    const open: Upstream[] = [resolveUpstream('primary', rawBase, pathRewrite, plugin, inject, new Map())]
    const restricted = new Map<string, Upstream[]>()
    for (const f of fallbackSpecs) {
      const upstream = resolveUpstream(f.index, f.rawBase, f.pathRewrite, plugin, inject, f.models)
      if (!f.serves) {
        open.push(upstream)
        continue
      }
      for (const key of f.serves) {
        const list = restricted.get(key)
        if (list) list.push(upstream)
        else restricted.set(key, [upstream])
      }
    }
    return { open, restricted }
  }
  return { name, plugin, services: planned, routeCount, resolve }
}

const position = (upstream: Upstream): number => (upstream.upstream === 'primary' ? -1 : upstream.upstream)

/** The upstreams that serve `key`, in the provider's order: the open ones and the key's own, merged. */
function upstreamsFor({ open, restricted }: ResolvedUpstreams, key: string): Upstream[] {
  const own = restricted.get(key)
  if (!own) return open
  const out: Upstream[] = []
  let i = 0
  let j = 0
  while (i < open.length || j < own.length) {
    if (j >= own.length || (i < open.length && position(open[i]!) < position(own[j]!))) out.push(open[i++]!)
    else out.push(own[j++]!)
  }
  return out
}

function buildProvider(plan: ProviderPlan, table: RouteTable): void {
  const resolved = plan.resolve()
  for (const { key, model, editModel } of plan.services) {
    const upstreams = upstreamsFor(resolved, key)
    const route = (upstream: Upstream, upstreamModel: string): SellerRoute => ({
      provider: plan.name,
      plugin: plan.plugin,
      upstream: upstream.upstream,
      baseUrl: upstream.baseUrl,
      upstreamModel,
      pathRewrite: upstream.pathRewrite,
      bodyInject: upstream.bodyInject,
      ...(upstream.problem ? { problem: upstream.problem } : {}),
    })
    for (const upstream of upstreams) table.add(key, upstream.identity, route(upstream, upstream.models.get(key) ?? model))
    if (editModel) for (const upstream of upstreams) table.add(key, upstream.identity, route(upstream, editModel))
  }
}

/** Never throws, whatever JSON value `config` is. */
export function deriveSellerRoutes(config: unknown, configText: string, env: Readonly<Record<string, string>>): SellerRoutes {
  const configDigest = sha256(typeof configText === 'string' ? configText : '')
  const rawInject = isObj(env) && hasOwn(env, BODY_INJECT_ENV) ? env[BODY_INJECT_ENV] : undefined
  const injectDigest = typeof rawInject === 'string' && rawInject !== '' ? sha256(rawInject) : null
  try {
    if (rawInject !== undefined && typeof rawInject !== 'string') throw new ConfigError(`${BODY_INJECT_ENV} is not a string`)
    const routeEnv = isObj(env) ? ROUTE_ENVS.find((key) => hasOwn(env, key)) : undefined
    if (routeEnv) throw new ConfigError(`the environment sets ${routeEnv}, which changes routes outside the config`)
    if (!isObj(config)) throw new ConfigError('the seller config is not an object')
    const seller = config['seller']
    if (!isObj(seller)) throw new ConfigError('the seller config has no seller section')
    const providers = seller['providers']
    if (!isObj(providers)) throw new ConfigError('the seller config has no providers')
    const inject = readBodyInject(rawInject)
    const table = new RouteTable()
    // Every provider is read and its rewrites counted, then every provider's routes are counted,
    // before any upstream is resolved or any route is built.
    const reads: ProviderRead[] = []
    const budget: RewriteBudget = { entries: 0, text: 0 }
    // The node matches a request to the providers that announce its exact service id, while the
    // routes are listed per service key: providers that announce one key under two spellings serve
    // two services the key cannot tell apart. The same id from several providers is one service.
    const announced = new Map<string, string>()
    for (const [name, cfg] of Object.entries(providers)) {
      const read = readProvider(name, cfg, inject, table, budget)
      if (!read) continue
      for (const id of read.advertised) {
        const key = serviceKey(id)
        const first = announced.get(key)
        if (first === undefined) announced.set(key, id)
        else if (first !== id) table.ambiguous.add(key)
      }
      reads.push(read)
    }
    const plans: ProviderPlan[] = []
    let routeCount = 0
    for (const read of reads) {
      const plan = read.plan()
      routeCount += plan.routeCount
      if (routeCount > MAX_SELLER_ROUTES) throw new ConfigError(`the seller config makes more than ${MAX_SELLER_ROUTES} routes`)
      plans.push(plan)
    }
    for (const plan of plans) buildProvider(plan, table)
    return { byService: table.byService, ambiguous: table.ambiguous, configDigest, injectDigest }
  } catch (err) {
    const error = err instanceof ConfigError ? err.message : `the seller config cannot be read: ${err instanceof Error ? err.message : String(err)}`
    return { byService: new Map(), ambiguous: new Set(), error, configDigest, injectDigest }
  }
}
