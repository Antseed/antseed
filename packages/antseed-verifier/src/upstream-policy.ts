import type { AllowedUpstreamRoute, UpstreamPolicyRequest } from './antseed-node-types.js'
import { canonicalJson, normalizeBaseUrl, serviceKey, type RouteProblem, type SellerRoute, type SellerRoutes } from './seller-routes.js'

export type { AllowedUpstreamRoute, UpstreamPolicyRequest } from './antseed-node-types.js'

/**
 * An upstream policy names, per seller service, the upstream routes the caller allows. The
 * verifier compares it with the routes it derives from the seller's measured config
 * (seller-routes.ts): a service passes when it has at least one route and every one of its
 * routes, fallbacks included, matches an allowed route exactly.
 */

/** The limits readUpstreamPolicyRequest checks. */
export const UPSTREAM_POLICY_LIMITS = {
  /**
   * The whole policy, in UTF-8 bytes: every string the reader accepts (the policy id, service ids,
   * base URLs, model names, path rewrite keys and values) and each body inject's compact JSON.
   */
  maxPolicyBytes: 262_144,
  maxServices: 512,
  maxServiceIdLength: 64,
  maxRoutesPerService: 16,
  minBaseUrlLength: 9,
  maxBaseUrlLength: 2048,
  maxUpstreamModelLength: 256,
  maxBodyInjects: 8,
  maxBodyInjectBytes: 4096,
  maxPathRewrites: 16,
  maxPathRewriteKeyLength: 512,
  maxPathRewriteValueLength: 512,
  /** How deep a body inject may nest. */
  maxBodyInjectDepth: 32,
} as const

export type UpstreamPolicyReadError = {
  code: 'invalid-policy' | 'too-many-services'
  text: string
  /** The request's id, when it is a valid one, so the error can still name the policy. */
  id?: string
}

/** What readUpstreamPolicyRequest returns: the checked copy, or why the policy is refused. */
export type UpstreamPolicyRead = { request: UpstreamPolicyRequest } | { error: UpstreamPolicyReadError }

const POLICY_ID = /^[0-9a-f]{64}$/
/** A service id goes into a sub-claim id, which must stay one line of ASCII. */
const SERVICE_ID = /^[\x20-\x7e]+$/
/** In a `u` regex, a surrogate that is not half of a pair is a code point of its own. */
const LONE_SURROGATE = /\p{Cs}/u
const REQUEST_KEYS = new Set(['version', 'id', 'services'])
/** `provider` is not a version 1 key: it is known only to refuse it with a clearer reason than an unknown key. */
const ROUTE_KEYS = new Set(['baseUrl', 'upstreamModel', 'allowBodyInject', 'pathRewrite', 'provider'])

class PolicyError extends Error {}

function fail(text: string): never {
  throw new PolicyError(text)
}

const encoder = new TextEncoder()

/** What the reader has accepted so far, against maxPolicyBytes. */
class Budget {
  private left: number = UPSTREAM_POLICY_LIMITS.maxPolicyBytes

  charge(text: string): void {
    this.left -= encoder.encode(text).length
    if (this.left < 0) fail(`the policy is over ${UPSTREAM_POLICY_LIMITS.maxPolicyBytes} bytes`)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** A caller's key for an error text, cut before it is quoted. */
function quoteKey(key: string): string {
  return JSON.stringify(key.length > 64 ? `${key.slice(0, 61)}...` : key)
}

function checkKeys(value: Record<string, unknown>, allowed: Set<string>, where: string): void {
  const unknown = Object.keys(value).find((k) => !allowed.has(k))
  if (unknown !== undefined) fail(`${where} has an unknown key ${quoteKey(unknown)}`)
}

/**
 * A copy of one body inject, made only of plain JSON data: no functions, non-finite numbers,
 * class instances or array holes. The walk stops past maxBodyInjectDepth, and once the values it
 * has seen add up to more than maxBodyInjectBytes. Each value takes at least that much room in
 * the compact JSON, so no inject within the limit is refused, and an object that holds the same
 * object many times cannot make the walk long.
 */
function readBodyInject(entry: unknown, where: string, budget: Budget): Record<string, unknown> {
  const L = UPSTREAM_POLICY_LIMITS
  const notJson = (): never => fail(`${where} must be a JSON object with at least one key, at most ${L.maxBodyInjectDepth} levels deep and ${L.maxBodyInjectBytes} bytes`)
  let size = 0
  const copy = (value: unknown, depth: number): unknown => {
    size += 1
    if (depth > L.maxBodyInjectDepth || size > L.maxBodyInjectBytes) notJson()
    if (value === null || typeof value === 'boolean') return value
    if (typeof value === 'string') {
      size += value.length
      // Checked here too, so a last string over the limit is refused before the inject is written as JSON.
      if (size > L.maxBodyInjectBytes) notJson()
      return value
    }
    if (typeof value === 'number') return Number.isFinite(value) ? value : notJson()
    if (Array.isArray(value)) {
      const out: unknown[] = []
      for (let i = 0; i < value.length; i++) out.push(copy(value[i], depth + 1))
      return out
    }
    if (isPlainObject(value)) {
      // No prototype, so a "__proto__" key stays an own key.
      const out: Record<string, unknown> = Object.create(null)
      for (const key of Object.keys(value)) {
        size += key.length
        if (size > L.maxBodyInjectBytes) notJson()
        out[key] = copy(value[key], depth + 1)
      }
      return out
    }
    return notJson()
  }
  if (!isPlainObject(entry) || Object.keys(entry).length === 0) notJson()
  const compact = JSON.stringify(copy(entry, 0))
  if (encoder.encode(compact).length > L.maxBodyInjectBytes) fail(`${where} is over ${L.maxBodyInjectBytes} bytes`)
  budget.charge(compact)
  return JSON.parse(compact) as Record<string, unknown>
}

function readRoute(value: unknown, where: string, budget: Budget): AllowedUpstreamRoute {
  const L = UPSTREAM_POLICY_LIMITS
  if (!isPlainObject(value)) fail(`${where} is not an object`)
  checkKeys(value, ROUTE_KEYS, where)
  if (value['provider'] !== undefined) fail(`${where}: a route's provider block is not supported yet`)

  const baseUrl = value['baseUrl']
  if (baseUrl === undefined) fail(`${where}: a route without baseUrl is not supported yet`)
  if (typeof baseUrl !== 'string' || baseUrl.length < L.minBaseUrlLength || baseUrl.length > L.maxBaseUrlLength) {
    fail(`${where}: baseUrl must be a string of ${L.minBaseUrlLength} to ${L.maxBaseUrlLength} characters`)
  }
  // The error is the reason only: the URL may hold a password or a token.
  const normalized = normalizeBaseUrl(baseUrl)
  if ('error' in normalized) fail(`${where}: baseUrl ${normalized.error}`)
  budget.charge(baseUrl)

  const upstreamModel = value['upstreamModel']
  if (typeof upstreamModel !== 'string' || upstreamModel.length < 1 || upstreamModel.length > L.maxUpstreamModelLength || upstreamModel.trim() === '') {
    fail(`${where}: upstreamModel must be a non-blank string of at most ${L.maxUpstreamModelLength} characters`)
  }
  if (LONE_SURROGATE.test(upstreamModel)) fail(`${where}: upstreamModel is not well-formed Unicode`)
  budget.charge(upstreamModel)

  const route: AllowedUpstreamRoute = { baseUrl, upstreamModel }

  const injects = value['allowBodyInject']
  if (injects !== undefined) {
    if (!Array.isArray(injects) || injects.length > L.maxBodyInjects) fail(`${where}: allowBodyInject must be a list of at most ${L.maxBodyInjects} objects`)
    // Every index, so a hole is refused rather than skipped.
    const copies: Record<string, unknown>[] = []
    for (let i = 0; i < injects.length; i++) copies.push(readBodyInject(injects[i], `${where}: allowBodyInject[${i}]`, budget))
    route.allowBodyInject = copies
  }

  const rewrite = value['pathRewrite']
  if (rewrite !== undefined) {
    if (!isPlainObject(rewrite)) fail(`${where}: pathRewrite must be an object`)
    const entries = Object.entries(rewrite)
    if (entries.length > L.maxPathRewrites) fail(`${where}: pathRewrite has more than ${L.maxPathRewrites} entries`)
    for (const [from, to] of entries) {
      if (from.length < 1 || from.length > L.maxPathRewriteKeyLength) {
        fail(`${where}: pathRewrite keys must be 1 to ${L.maxPathRewriteKeyLength} characters`)
      }
      if (typeof to !== 'string' || to.length < 1 || to.length > L.maxPathRewriteValueLength) {
        fail(`${where}: pathRewrite values must be strings of 1 to ${L.maxPathRewriteValueLength} characters`)
      }
      budget.charge(from)
      budget.charge(to)
    }
    route.pathRewrite = Object.fromEntries(entries) as Record<string, string>
  }
  return route
}

/**
 * Check a caller's upstream policy request against its shape and limits. Returns a checked copy,
 * or why it is refused. Never throws, whatever it is given.
 */
export function readUpstreamPolicyRequest(value: unknown): UpstreamPolicyRead {
  let id: string | undefined
  try {
    const L = UPSTREAM_POLICY_LIMITS
    const budget = new Budget()
    if (!isPlainObject(value)) fail('the policy is not an object')
    // Read the id first, so any later refusal still names the policy.
    const rawId = value['id']
    if (typeof rawId === 'string' && POLICY_ID.test(rawId)) id = rawId
    checkKeys(value, REQUEST_KEYS, 'the policy')
    if (value['version'] !== 1) fail('the policy version is not 1')
    if (id === undefined) fail('the policy id is not 64 lowercase hex')
    budget.charge(id)
    const services = value['services']
    if (!isPlainObject(services)) fail('services is not an object')
    const ids = Object.keys(services)
    if (ids.length > L.maxServices) {
      return { error: { code: 'too-many-services', text: `${ids.length} services requested, at most ${L.maxServices}`, id } }
    }
    if (ids.length === 0) fail('services is empty')

    const keys = new Set<string>()
    const checked: [string, AllowedUpstreamRoute[]][] = []
    for (const serviceId of ids) {
      if (serviceId.length < 1 || serviceId.length > L.maxServiceIdLength || !SERVICE_ID.test(serviceId) || serviceId.trim() === '') {
        fail(`a service id must be 1 to ${L.maxServiceIdLength} printable ASCII characters, not all spaces`)
      }
      budget.charge(serviceId)
      const key = serviceKey(serviceId)
      if (keys.has(key)) fail(`two service ids share the key ${JSON.stringify(key)}`)
      keys.add(key)
      const where = `service ${JSON.stringify(serviceId)}`
      const routes = services[serviceId]
      if (!Array.isArray(routes) || routes.length < 1 || routes.length > L.maxRoutesPerService) {
        fail(`${where} must list 1 to ${L.maxRoutesPerService} routes`)
      }
      // Every index, so a hole is refused rather than skipped.
      const read: AllowedUpstreamRoute[] = []
      for (let i = 0; i < routes.length; i++) read.push(readRoute(routes[i], `${where} route ${i}`, budget))
      checked.push([serviceId, read])
    }
    return { request: { version: 1, id, services: Object.fromEntries(checked) } }
  } catch (err) {
    const text = err instanceof PolicyError ? err.message : 'the policy could not be read'
    return { error: { code: 'invalid-policy', text, ...(id !== undefined ? { id } : {}) } }
  }
}

export type ServiceFailureCode =
  | 'not-served'
  | 'route-not-allowed'
  | 'path-rewrite'
  | 'body-inject'
  | 'body-inject-model'
  | 'body-inject-invalid'
  | 'base-url'
  | 'ambiguous-service'
  | 'unsupported-plugin'
  | 'unsupported-image'
  | 'unsupported-config'

export type ServiceVerdict = { ok: true; routes: number } | { ok: false; code: ServiceFailureCode; text: string }

/** At most this many characters of one seller string go into a detail. */
const MAX_QUOTED = 200

/**
 * Seller config text for a one-line ASCII detail: anything outside printable ASCII becomes "?",
 * whitespace runs become one space, and a long value is cut.
 */
export function asciiText(text: string, max = MAX_QUOTED): string {
  const clean = text.replace(/[^\x20-\x7e]/g, '?').replace(/ {2,}/g, ' ')
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean
}

/** A seller string, quoted: JSON escapes keep a quote inside it from ending the quote. */
function q(text: string): string {
  return JSON.stringify(asciiText(text))
}

function where(d: SellerRoute): string {
  return `provider ${q(d.provider)} ${d.upstream === 'primary' ? 'primary' : `fallback ${d.upstream}`}`
}

function sameRewrite(a: Record<string, string>, b: Record<string, string>): boolean {
  const ak = Object.keys(a)
  return ak.length === Object.keys(b).length && ak.every((k) => Object.hasOwn(b, k) && b[k] === a[k])
}

function routeFailure(d: SellerRoute & { problem: RouteProblem }): ServiceVerdict & { ok: false } {
  switch (d.problem) {
    case 'base-url':
      // Never the URL itself: a rejected base URL may hold a password or a token in its credentials, query or fragment.
      return { ok: false, code: 'base-url', text: `${where(d)} base URL is not a plain https base URL without credentials, query or fragment` }
    case 'path-rewrite':
      return { ok: false, code: 'path-rewrite', text: `${where(d)} has a path rewrite the verifier cannot read` }
    case 'body-inject-model':
      return { ok: false, code: 'body-inject-model', text: 'OPENAI_BODY_INJECT_JSON sets "model" or "service", which replaces the upstream model' }
    case 'body-inject-invalid':
      return { ok: false, code: 'body-inject-invalid', text: 'OPENAI_BODY_INJECT_JSON is not a JSON object, or has a "__proto__" key' }
    case 'unsupported-plugin':
      return unsupportedPlugin(d)
  }
}

function unsupportedPlugin(d: SellerRoute): ServiceVerdict & { ok: false } {
  return { ok: false, code: 'unsupported-plugin', text: `provider ${q(d.provider)} uses the ${q(d.plugin)} plugin, which the upstream policy does not cover` }
}

/**
 * Judge one requested service: it passes when the measured config serves it and every one of its
 * routes matches an allowed route. On a failure the code names the first check that stopped it.
 */
export function evaluateService(routes: SellerRoutes, key: string, allowed: readonly AllowedUpstreamRoute[]): ServiceVerdict {
  if (routes.error !== undefined) return { ok: false, code: 'unsupported-config', text: asciiText(routes.error, 400) }
  if (routes.ambiguous.has(key)) {
    return { ok: false, code: 'ambiguous-service', text: `two services of the measured config differ only by case or spaces (${q(key)})` }
  }
  const derived = routes.byService.get(key)
  if (!derived || derived.length === 0) return { ok: false, code: 'not-served', text: `the measured config has no enabled service ${q(key)}` }
  const unsupported = derived.find((d) => d.problem === 'unsupported-plugin')
  if (unsupported) return unsupportedPlugin(unsupported)

  const policyRoutes = allowed.map((a) => {
    // A version 1 route names a base URL and nothing attests the upstream. An untyped caller that
    // skips readUpstreamPolicyRequest may still pass a route that is not an object, has a provider
    // block or no base URL, or an allowBodyInject that is not a list or a pathRewrite that is not an
    // object, or an inject that cannot be written as JSON: such a route matches nothing, as does a
    // base URL that does not normalize or a model that is not a string. readUpstreamPolicyRequest
    // refuses all of them first; this keeps a direct caller from widening the match or throwing.
    const untyped: { baseUrl?: unknown; provider?: unknown; upstreamModel?: unknown; pathRewrite?: unknown; allowBodyInject?: unknown } =
      isPlainObject(a) ? a : {}
    let shapeOk = isPlainObject(a)
      && untyped.provider === undefined
      && (untyped.allowBodyInject === undefined || Array.isArray(untyped.allowBodyInject))
      && (untyped.pathRewrite === undefined || isPlainObject(untyped.pathRewrite))
    let injects: string[] = []
    if (shapeOk && Array.isArray(untyped.allowBodyInject)) {
      try {
        injects = untyped.allowBodyInject.map((e) => canonicalJson(e))
      } catch {
        shapeOk = false
      }
    }
    const url = shapeOk && typeof untyped.baseUrl === 'string' ? normalizeBaseUrl(untyped.baseUrl) : undefined
    return {
      baseUrl: url !== undefined && 'url' in url ? url.url : null,
      upstreamModel: typeof untyped.upstreamModel === 'string' ? untyped.upstreamModel.trim() : null,
      pathRewrite: shapeOk && isPlainObject(untyped.pathRewrite) ? (untyped.pathRewrite as Record<string, string>) : {},
      injects,
    }
  })

  for (const d of derived) {
    if (d.problem) return routeFailure({ ...d, problem: d.problem })
    const sameTarget = policyRoutes.filter((a) => a.baseUrl !== null && a.baseUrl === d.baseUrl && a.upstreamModel !== null && a.upstreamModel === d.upstreamModel)
    if (sameTarget.length === 0) {
      return { ok: false, code: 'route-not-allowed', text: `${where(d)} sends ${q(d.upstreamModel)} to ${asciiText(d.baseUrl)}, which the policy does not list` }
    }
    const sameRewrites = sameTarget.filter((a) => sameRewrite(a.pathRewrite, d.pathRewrite))
    if (sameRewrites.length === 0) {
      const text = Object.keys(d.pathRewrite).length > 0
        ? `${where(d)} rewrites paths the policy does not list`
        : `${where(d)} rewrites no paths, and the policy lists this route only with a path rewrite`
      return { ok: false, code: 'path-rewrite', text }
    }
    const inject = d.bodyInject
    if (inject !== null && !sameRewrites.some((a) => a.injects.includes(inject))) {
      const digest = routes.injectDigest ? ` (sha256 ${routes.injectDigest})` : ''
      return { ok: false, code: 'body-inject', text: `${where(d)} sets OPENAI_BODY_INJECT_JSON${digest}, which the route does not allow` }
    }
  }
  return { ok: true, routes: derived.length }
}
