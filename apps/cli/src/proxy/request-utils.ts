import { isRouterOptions, shouldEmitDebugLine, type PeerInfo, type RouterOptions, type SerializedHttpRequest, type SerializedHttpResponse } from '@antseed/node'
import { DATA_SERVICE_PATH_PREFIX, dataServicePath, dataServiceRoute, extractRequestBodyFields, forEachMultipartPart, headerValue, isMultipartFormData, nativeVideoRoute, parseJsonObject, requestService, type DataServiceRoute } from '@antseed/api-adapter'

function isTruthyDebugValue(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase())
}

function shouldEmitProxyLog(args: unknown[]): boolean {
  return shouldEmitDebugLine(`[proxy] ${args.map((arg) => typeof arg === 'string' ? arg : String(arg)).join(' ')}`)
}

export function DEBUG(): boolean {
  return isTruthyDebugValue(process.env['ANTSEED_DEBUG'])
}

export function log(...args: unknown[]): void {
  if (DEBUG() && shouldEmitProxyLog(args)) console.log('[proxy]', ...args)
}

function getHeader(headers: Record<string, string>, name: string): string {
  return headers[name] ?? headers[name.charAt(0).toUpperCase() + name.slice(1)] ?? ''
}

export function normalizePeerId(value: string): string | null {
  const trimmed = value.trim().toLowerCase()
  const withoutPrefix = trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed
  return /^[0-9a-f]{40}$/.test(withoutPrefix) ? withoutPrefix : null
}

export function parsePeerPinnedService(value: string): { peerId: string; service: string } | null {
  const separatorIndex = value.indexOf('@')
  if (separatorIndex <= 0 || separatorIndex === value.length - 1) {
    return null
  }

  const peerId = normalizePeerId(value.slice(0, separatorIndex))
  const service = value.slice(separatorIndex + 1).trim()
  if (!peerId || service.length === 0) {
    return null
  }
  return { peerId, service }
}

export function extractRequestedService(request: SerializedHttpRequest): string | null {
  // A data request names its service in the path; its body is the operation's own.
  const dataRoute = dataServiceRoute(request)
  if (dataRoute) return dataRoute.service
  if (nativeVideoRoute(request)) return requestService(request) ?? null
  const contentType = getHeader(request.headers, 'content-type').toLowerCase()
  if (!contentType.includes('application/json') && !contentType.startsWith('multipart/form-data')) {
    return null
  }
  const parsed = extractRequestBodyFields(request.headers, request.body)
  if (!parsed) return null

  const service = parsed.service ?? parsed.model
  if (typeof service === 'string' && service.trim().length > 0) {
    return service.trim()
  }
  return null
}

function summarizeMessageShape(messagesRaw: unknown): string {
  if (!Array.isArray(messagesRaw)) {
    return 'msgShape=none'
  }

  const roleCounts = new Map<string, number>()
  const contentKindCounts = new Map<string, number>()
  const blockTypeCounts = new Map<string, number>()
  let invalidMessages = 0
  let firstRole = 'none'
  let lastRole = 'none'

  const bump = (map: Map<string, number>, key: string): void => {
    map.set(key, (map.get(key) ?? 0) + 1)
  }

  for (const entry of messagesRaw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      invalidMessages += 1
      continue
    }

    const message = entry as Record<string, unknown>
    const role = typeof message.role === 'string' && message.role.trim().length > 0
      ? message.role.trim().toLowerCase()
      : 'invalid-role'
    bump(roleCounts, role)
    if (firstRole === 'none') {
      firstRole = role
    }
    lastRole = role

    const content = message.content
    if (typeof content === 'string') {
      bump(contentKindCounts, 'string')
      continue
    }
    if (Array.isArray(content)) {
      bump(contentKindCounts, 'array')
      for (const block of content) {
        if (!block || typeof block !== 'object' || Array.isArray(block)) {
          bump(blockTypeCounts, 'invalid')
          continue
        }
        const blockType = typeof (block as Record<string, unknown>).type === 'string'
          ? String((block as Record<string, unknown>).type).trim().toLowerCase()
          : 'missing-type'
        bump(blockTypeCounts, blockType || 'missing-type')
      }
      continue
    }
    if (content && typeof content === 'object') {
      bump(contentKindCounts, 'object')
      continue
    }
    bump(contentKindCounts, 'other')
  }

  const joinMap = (map: Map<string, number>): string => (
    [...map.entries()]
      .sort((left, right) => left[0].localeCompare(right[0]))
      .map(([key, value]) => `${key}:${String(value)}`)
      .join(',')
  )

  const roleSummary = joinMap(roleCounts) || 'none'
  const contentSummary = joinMap(contentKindCounts) || 'none'
  const blockSummary = joinMap(blockTypeCounts) || 'none'

  return [
    `msgShape=roles{${roleSummary}}`,
    `content{${contentSummary}}`,
    `blocks{${blockSummary}}`,
    `firstRole=${firstRole}`,
    `lastRole=${lastRole}`,
    `invalidMsgs=${String(invalidMessages)}`,
  ].join(' ')
}

/**
 * A request target for the debug log. A data call's API path and query are its caller's own (search
 * terms, record ids), so only its service shows, with how many characters were left out.
 */
export function loggableRequestTarget(path: string): string {
  const route = dataServiceRoute({ path })
  if (route) return `${DATA_SERVICE_PATH_PREFIX}${encodeURIComponent(route.service)}/[${route.remainder.length} chars not logged]`
  if (!path.toLowerCase().startsWith(DATA_SERVICE_PATH_PREFIX)) return path
  return `${DATA_SERVICE_PATH_PREFIX}[${path.length - DATA_SERVICE_PATH_PREFIX.length} chars not logged]`
}

/** A request's shape for the debug log; a data call's body is its API's own, so only its size shows. */
export function summarizeRequestShape(request: SerializedHttpRequest): string {
  const contentType = getHeader(request.headers, 'content-type').toLowerCase()
  const accept = getHeader(request.headers, 'accept').toLowerCase()
  const providerHeader = request.headers['x-antseed-provider'] ?? 'none'
  const preferPeerHeader = request.headers['x-antseed-prefer-peer'] ?? 'none'
  const service = extractRequestedService(request) ?? 'none'
  const wantsStreaming = requestWantsStreaming(request.headers, request.body)

  const baseParts = [
    `method=${request.method}`,
    `path=${loggableRequestTarget(request.path)}`,
    `provider=${providerHeader}`,
    `preferPeer=${preferPeerHeader}`,
    `contentType=${contentType || 'none'}`,
    `accept=${accept || 'none'}`,
    `stream=${String(wantsStreaming)}`,
    `service=${service}`,
    `bodyBytes=${String(request.body.length)}`,
  ]

  const jsonBody = dataServiceRoute(request) ? null : parseJsonObject(request.body)
  if (!jsonBody) {
    return baseParts.join(' ')
  }

  const messagesRaw = jsonBody.messages
  const toolsRaw = jsonBody.tools
  const messageCount = Array.isArray(messagesRaw) ? messagesRaw.length : 0
  const toolCount = Array.isArray(toolsRaw) ? toolsRaw.length : 0
  const maxTokens = Number(jsonBody.max_tokens ?? jsonBody.maxTokens)
  const keys = Object.keys(jsonBody).sort().join(',')

  baseParts.push(`messages=${String(messageCount)}`)
  baseParts.push(`tools=${String(toolCount)}`)
  if (Number.isFinite(maxTokens) && maxTokens > 0) {
    baseParts.push(`maxTokens=${String(Math.floor(maxTokens))}`)
  }
  if (keys.length > 0) {
    baseParts.push(`keys=[${keys}]`)
  }
  baseParts.push(summarizeMessageShape(messagesRaw))

  return baseParts.join(' ')
}

/** An error answer for the debug log: a data API's own text can repeat its caller's inputs, so a data call shows only its size. */
export function summarizeErrorForLog(response: SerializedHttpResponse, dataCall: boolean): string {
  return dataCall ? `${response.body.length} bytes, not logged for a data call` : summarizeErrorResponse(response)
}

export function summarizeErrorResponse(response: SerializedHttpResponse): string {
  const contentType = (response.headers['content-type'] ?? '').toLowerCase()
  if (!response.body || response.body.length === 0) {
    return 'empty response body'
  }

  const raw = new TextDecoder().decode(response.body).trim()
  if (raw.length === 0) {
    return 'empty response body'
  }

  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const object = parsed as Record<string, unknown>
        const nestedError = object.error && typeof object.error === 'object' && !Array.isArray(object.error)
          ? (object.error as Record<string, unknown>)
          : null
        const message = (
          (typeof nestedError?.message === 'string' && nestedError.message)
          || (typeof object.message === 'string' && object.message)
          || (typeof object.detail === 'string' && object.detail)
        )
        if (message) {
          return `message="${message}"`
        }
      }
    } catch {
      // fall through to raw snippet
    }
  }

  const compact = raw.replace(/\s+/g, ' ')
  const maxChars = 280
  const snippet = compact.length > maxChars ? `${compact.slice(0, maxChars)}...` : compact
  return `body="${snippet}"`
}

export function requestWantsStreaming(
  headers: Record<string, string>,
  body: Uint8Array,
  bodyFields?: Record<string, unknown> | null,
): boolean {
  if (getHeader(headers, 'accept').toLowerCase().includes('text/event-stream')) {
    return true
  }

  if (!getHeader(headers, 'content-type').toLowerCase().includes('application/json') || body.length === 0) {
    return false
  }

  const parsed = bodyFields !== undefined ? bodyFields : parseJsonObject(body)
  return parsed?.stream === true
}

function extractHostFromAddress(address: string): string {
  const trimmed = address.trim()
  if (trimmed.length === 0) return ''

  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    return end > 1 ? trimmed.slice(1, end).toLowerCase() : ''
  }

  const idx = trimmed.lastIndexOf(':')
  if (idx > 0) {
    return trimmed.slice(0, idx).toLowerCase()
  }
  return trimmed.toLowerCase()
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

export function isLoopbackPeer(peer: PeerInfo): boolean {
  if (!peer.publicAddress) {
    return false
  }
  const host = extractHostFromAddress(peer.publicAddress)
  return isLoopbackHost(host)
}

/**
 * Model alias that tool configs can carry instead of a concrete
 * `<peerId>@<service>` key. The buyer substitutes the session's default
 * routed model at request time, so the route selected in the desktop
 * (floating pill / VPR) applies to already-running tool sessions without
 * rewriting their configs.
 */
export const ROUTED_MODEL_ALIAS = 'antseed'

export function substituteRoutedModelAlias(
  body: Uint8Array,
  headers: Record<string, string>,
  defaultRoutedModel: string | null,
): { body: Uint8Array; headers: Record<string, string>; aliasRequested: boolean; substituted: boolean } {
  if (!getHeader(headers, 'content-type').toLowerCase().includes('application/json') || body.length === 0) {
    return { body, headers, aliasRequested: false, substituted: false }
  }
  const obj = parseJsonObject(body)
  if (!obj) {
    return { body, headers, aliasRequested: false, substituted: false }
  }

  const rawModel = typeof obj['model'] === 'string' ? obj['model'].trim() : ''
  const rawService = typeof obj['service'] === 'string' ? obj['service'].trim() : ''
  const modelIsAlias = rawModel.toLowerCase() === ROUTED_MODEL_ALIAS
  const serviceIsAlias = rawService.toLowerCase() === ROUTED_MODEL_ALIAS
  if (!modelIsAlias && !serviceIsAlias) {
    return { body, headers, aliasRequested: false, substituted: false }
  }

  const target = defaultRoutedModel?.trim()
  if (!target) {
    return { body, headers, aliasRequested: true, substituted: false }
  }
  if (modelIsAlias) obj['model'] = target
  if (serviceIsAlias) obj['service'] = target
  const { body: rewritten, headers: updatedHeaders } = encodeRewrittenJsonBody(obj, headers)
  return { body: rewritten, headers: updatedHeaders, aliasRequested: true, substituted: true }
}

/**
 * Marker header the system proxy stamps on requests whose `model` field IT
 * rewrote from the connect-time route — intercepted tools (Claude Code
 * talking to api.anthropic.com through the MITM proxy) send upstream model
 * names, not an Antseed route, so the model on such requests is Antseed
 * plumbing rather than a client choice. The buyer treats those models like
 * the routed-model alias for per-chat routing: a chat's pinned model
 * overrides the proxy-resolved route. Internal — stripped before dispatch.
 */
export const SYSTEM_ROUTED_MODEL_HEADER = 'x-antseed-system-routed'

/** Internal profile marker stamped by the system proxy so intercepted app
    traffic is attributed to the Connected App profile that captured it,
    rather than to a generic SDK User-Agent. Stripped before dispatch. */
export const SYSTEM_PROXY_SOURCE_HEADER = 'x-antseed-system-proxy-source'

/** Names the stored buyer identity (wallet) that pays for a request; absent
    means the default identity. Local to the buyer — stripped before dispatch. */
export const BUYER_IDENTITY_HEADER = 'x-antseed-buyer-identity'

/** The most a video create may cost, in USDC base units (the gateway sends what
    is left of the key's spend limits). Can only lower the buyer's own video
    limit. Local to the buyer — stripped before dispatch. */
export const MAX_VIDEO_COST_HEADER = 'x-antseed-max-video-usdc'

/** Stamps `x-antseed-provider` case-insensitively so buyer-core bills and routes under the chosen provider. */
export function withProviderHeader(request: SerializedHttpRequest, provider: string): SerializedHttpRequest {
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() !== 'x-antseed-provider') headers[key] = value
  }
  headers['x-antseed-provider'] = provider
  return { ...request, headers }
}

function rewriteMultipartServiceField(
  body: Uint8Array,
  contentType: string,
  serviceId: string,
): Uint8Array | null {
  const utf8 = new TextDecoder()
  const targets: Array<{ start: number; end: number }> = []
  const parsed = forEachMultipartPart(body, contentType, (part) => {
    if (part.isFile || (part.name !== 'service' && part.name !== 'model')) return
    if (part.end - part.start > 64 * 1024) return
    const value = utf8.decode(body.subarray(part.start, part.end)).trim()
    if (value.length > 0 && value !== serviceId) {
      targets.push({ start: part.start, end: part.end })
    }
  })
  if (!parsed || targets.length === 0) return null

  targets.sort((a, b) => a.start - b.start)
  const replacement = new TextEncoder().encode(serviceId)
  const chunks: Uint8Array[] = []
  let cursor = 0
  for (const target of targets) {
    chunks.push(body.subarray(cursor, target.start), replacement)
    cursor = target.end
  }
  chunks.push(body.subarray(cursor))
  return Buffer.concat(chunks)
}

/**
 * Rewrite every present routed service/model field (`service` and/or `model`)
 * in a JSON or `multipart/form-data` request body without altering binary file parts.
 */
export function rewriteRoutedServiceInBody(
  body: Uint8Array,
  headers: Record<string, string>,
  serviceId: string,
): { body: Uint8Array; headers: Record<string, string>; overridden: boolean } {
  if (body.length === 0) return { body, headers, overridden: false }
  const contentType = headerValue(headers, 'content-type')
  if (contentType && isMultipartFormData(contentType)) {
    const rewritten = rewriteMultipartServiceField(body, contentType, serviceId)
    if (!rewritten) return { body, headers, overridden: false }
    return { body: rewritten, headers: withContentLength(headers, rewritten.length), overridden: true }
  }
  if (contentType.trim() !== '' && !contentType.toLowerCase().includes('application/json')) {
    return { body, headers, overridden: false }
  }
  const obj = parseJsonObject(body)
  if (!obj) return { body, headers, overridden: false }
  const rawService = typeof obj['service'] === 'string' ? obj['service'].trim() : ''
  const rawModel = typeof obj['model'] === 'string' ? obj['model'].trim() : ''
  const needsService = rawService.length > 0 && rawService !== serviceId
  const needsModel = rawModel.length > 0 && rawModel !== serviceId
  if (!needsService && !needsModel) {
    return { body, headers, overridden: false }
  }
  if (needsService) obj['service'] = serviceId
  if (needsModel) obj['model'] = serviceId
  const { body: rewritten, headers: updatedHeaders } = encodeRewrittenJsonBody(obj, headers)
  return { body: rewritten, headers: updatedHeaders, overridden: true }
}

/**
 * Replace a proxy-assigned model with the chat's pinned route. Only used for
 * requests carrying SYSTEM_ROUTED_MODEL_HEADER — client-chosen models are
 * never overridden.
 */
export function overrideRoutedModelInBody(
  body: Uint8Array,
  headers: Record<string, string>,
  pinnedModel: string,
): { body: Uint8Array; headers: Record<string, string>; overridden: boolean } {
  if (!getHeader(headers, 'content-type').toLowerCase().includes('application/json') || body.length === 0) {
    return { body, headers, overridden: false }
  }
  const obj = parseJsonObject(body)
  if (!obj) {
    return { body, headers, overridden: false }
  }
  const rawModel = typeof obj['model'] === 'string' ? obj['model'].trim() : ''
  if (!rawModel || rawModel === pinnedModel) {
    return { body, headers, overridden: false }
  }
  obj['model'] = pinnedModel
  if (typeof obj['service'] === 'string' && obj['service'].trim() === rawModel) {
    obj['service'] = pinnedModel
  }
  const { body: rewritten, headers: updatedHeaders } = encodeRewrittenJsonBody(obj, headers)
  return { body: rewritten, headers: updatedHeaders, overridden: true }
}

function encodeRewrittenJsonBody(
  obj: Record<string, unknown>,
  headers: Record<string, string>,
): { body: Uint8Array; headers: Record<string, string> } {
  const rewritten = new TextEncoder().encode(JSON.stringify(obj))
  return { body: rewritten, headers: withContentLength(headers, rewritten.length) }
}

function withContentLength(headers: Record<string, string>, length: number): Record<string, string> {
  const updatedHeaders = { ...headers }
  for (const key of Object.keys(updatedHeaders)) {
    if (key.toLowerCase() === 'content-length') {
      updatedHeaders[key] = String(length)
    }
  }
  return updatedHeaders
}

/**
 * Rewrites a multipart form's `peerId@model` text field to the bare model,
 * e.g. on `/v1/images/edits`. Only that field's bytes change: the boundary and
 * every other part, file parts included, are kept as sent.
 */
function rewritePeerPinnedMultipartModel(
  body: Uint8Array,
  headers: Record<string, string>,
): { body: Uint8Array; headers: Record<string, string>; pinnedPeerId: string | null } {
  const unchanged = { body, headers, pinnedPeerId: null }
  const boundaryMatch = /^multipart\/form-data\s*;.*?boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(getHeader(headers, 'content-type').trim())
  const boundary = (boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? '').trim()
  if (!boundary) return unchanged

  // latin1 maps each byte to one char, so string offsets are byte offsets.
  const text = new TextDecoder('latin1').decode(body)
  const delimiter = `--${boundary}`
  let index = text.indexOf(delimiter)
  while (index !== -1) {
    index += delimiter.length
    if (text.startsWith('--', index)) break
    const headerEnd = text.indexOf('\r\n\r\n', index)
    if (headerEnd === -1) break
    const next = text.indexOf(`\r\n${delimiter}`, headerEnd + 4)
    if (next === -1) break
    const params = /content-disposition:\s*form-data\s*;([^\r\n]*)/i.exec(text.slice(index, headerEnd))?.[1]
    if (params !== undefined && !/filename\s*=/i.test(params) && /(?:^|;)\s*name="model"/i.test(params)) {
      const start = headerEnd + 4
      const parsed = parsePeerPinnedService(new TextDecoder().decode(body.subarray(start, next)).trim())
      if (!parsed) return unchanged
      const service = new TextEncoder().encode(parsed.service)
      const rewritten = new Uint8Array(body.length - (next - start) + service.length)
      rewritten.set(body.subarray(0, start))
      rewritten.set(service, start)
      rewritten.set(body.subarray(next), start + service.length)
      return { body: rewritten, headers: withContentLength(headers, rewritten.length), pinnedPeerId: parsed.peerId }
    }
    index = next + 2
  }
  return unchanged
}

/**
 * A data request that names `<peerId>@<service>` in its path: the same request
 * with the bare service, and the seller it pins. The body is never touched.
 */
export function rewritePeerPinnedDataService(
  request: SerializedHttpRequest,
  route: DataServiceRoute | null = dataServiceRoute(request),
): { request: SerializedHttpRequest; pinnedPeerId: string | null } {
  const pin = route ? parsePeerPinnedService(route.service) : null
  if (!route || !pin) return { request, pinnedPeerId: null }
  return { request: { ...request, path: dataServicePath(route, pin.service) }, pinnedPeerId: pin.peerId }
}

export function rewritePeerPinnedServiceInBody(
  body: Uint8Array,
  headers: Record<string, string>,
): { body: Uint8Array; headers: Record<string, string>; pinnedPeerId: string | null } {
  const contentType = getHeader(headers, 'content-type').toLowerCase()
  if (body.length > 0 && contentType.startsWith('multipart/form-data')) {
    return rewritePeerPinnedMultipartModel(body, headers)
  }
  if (!contentType.includes('application/json') || body.length === 0) {
    return { body, headers, pinnedPeerId: null }
  }
  const obj = parseJsonObject(body)
  if (!obj) {
    return { body, headers, pinnedPeerId: null }
  }

  const rawModel = typeof obj['model'] === 'string' ? obj['model'].trim() : ''
  const rawService = typeof obj['service'] === 'string' ? obj['service'].trim() : ''
  const parsedModel = rawModel ? parsePeerPinnedService(rawModel) : null
  const parsedService = rawService ? parsePeerPinnedService(rawService) : null
  const parsed = parsedModel ?? parsedService
  if (!parsed) {
    return { body, headers, pinnedPeerId: null }
  }

  if (parsedModel) {
    obj['model'] = parsedModel.service
    if (obj['service'] === undefined || obj['service'] === rawModel) {
      obj['service'] = parsedModel.service
    }
  } else if (parsedService) {
    obj['service'] = parsedService.service
    if (obj['model'] === undefined || obj['model'] === rawService) {
      obj['model'] = parsedService.service
    }
  }

  const { body: rewritten, headers: updatedHeaders } = encodeRewrittenJsonBody(obj, headers)
  return { body: rewritten, headers: updatedHeaders, pinnedPeerId: parsed.peerId }
}

/**
 * Per-request router settings: the body's optional `routing` object, in the serving router's
 * protocol terms (for `irp-suggest`: `{ "cost_quality_tradeoff": 0-10 }`). They are checked
 * against that router's protocol only once the request is known to go through a router.
 */
export type RequestRoutingOptions = RouterOptions

/**
 * Reads and removes the body's `routing` object, so it never reaches a seller.
 * It only applies when the request is served through a routing service. A malformed one is
 * still removed; `invalid` carries the error for the caller to report only when a router is
 * used, so other requests drop it silently.
 */
export function takeRoutingOptions(
  request: SerializedHttpRequest,
): { kind: 'none' } | { kind: 'options'; request: SerializedHttpRequest; options: RequestRoutingOptions; invalid?: string } {
  if (!getHeader(request.headers, 'content-type').toLowerCase().includes('application/json') || request.body.length === 0) {
    return { kind: 'none' }
  }
  const obj = parseJsonObject(request.body)
  if (!obj || !('routing' in obj)) return { kind: 'none' }
  const routing = obj['routing']
  delete obj['routing']
  const { body, headers } = encodeRewrittenJsonBody(obj, request.headers)
  const stripped = { ...request, body, headers }
  if (routing === null || routing === undefined) return { kind: 'options', request: stripped, options: {} }
  return isRouterOptions(routing)
    ? { kind: 'options', request: stripped, options: { ...routing } }
    : { kind: 'options', request: stripped, options: {}, invalid: '`routing` must be an object of router settings with string, number or boolean values.' }
}
