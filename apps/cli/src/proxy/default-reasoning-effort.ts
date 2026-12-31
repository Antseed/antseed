import { isReasoningEffort, type SerializedHttpRequest, type ServiceCapabilities } from '@antseed/node'
import { canonicalModelKey } from '@antseed/node/model-identity'
import { parseJsonObject } from '@antseed/api-adapter'
import type { BuyerReasoningEffortConfig } from '../config/types.js'
import { isReasoningEffortOff } from '../reasoning-effort.js'
import type { ServiceApiProtocol } from './service-api-adapter.js'
import { withContentLength } from './request-utils.js'

/** Request paths the buyer adds an effort to, each with its client format. */
const EFFORT_REQUEST_PATHS: ReadonlyMap<string, ServiceApiProtocol> = new Map([
  ['/v1/chat/completions', 'openai-chat-completions'],
  ['/v1/responses', 'openai-responses'],
])
/** Seller formats that get an added effort. Not Anthropic Messages, where thinking has its own switch. */
const EFFORT_TARGET_PROTOCOLS: ReadonlySet<string> = new Set(['openai-chat-completions', 'openai-responses'])
/** Top-level request fields that mean the client made its own reasoning choice. */
const CLIENT_REASONING_KEYS: readonly string[] = [
  'reasoning_effort', 'thinking', 'enable_thinking', 'thinking_budget', 'thinking_config', 'include_reasoning', 'think',
]
/** Fields inside a top-level object that mean the same. */
const CLIENT_NESTED_REASONING_KEYS: Readonly<Record<string, readonly string[]>> = {
  chat_template_kwargs: ['enable_thinking', 'thinking'],
  venice_parameters: ['disable_thinking'],
}

function levelOrNull(value: string): string | null {
  return isReasoningEffort(value) && !isReasoningEffortOff(value) ? value : null
}

/** `buyer.reasoningEffort` as requests read it: null is no level, `models` is by canonical model key. */
export interface ReasoningEffortLevels {
  default: string | null
  models: ReadonlyMap<string, string | null>
}

/** Copies the setting once, when it is loaded, so no request has to canonicalize the configured models. */
export function reasoningEffortLevels(config: BuyerReasoningEffortConfig): ReasoningEffortLevels {
  return {
    default: levelOrNull(config.default),
    models: new Map(Object.entries(config.models).map(([model, level]) => [canonicalModelKey(model), levelOrNull(level)])),
  }
}

/**
 * The level the buyer wants for `model`, or null for none.
 * Order: `config.models` by canonical model key, else `config.default`. "off", an invalid label,
 * a null config or a request header of "off" give null.
 */
function wantedReasoningEffort(
  config: ReasoningEffortLevels | null,
  model: string | null,
  header: string | undefined,
): string | null {
  if (!config || (header !== undefined && isReasoningEffortOff(header.trim()))) return null
  // A model's own null ("off") does not fall back to the default.
  const own = model && config.models.size > 0 ? config.models.get(canonicalModelKey(model)) : undefined
  return own === undefined ? config.default : own
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function clientChoseReasoning(body: Record<string, unknown>): boolean {
  if (CLIENT_REASONING_KEYS.some((key) => hasOwn(body, key))) return true
  return Object.entries(CLIENT_NESTED_REASONING_KEYS).some(([field, keys]) => {
    const nested = body[field]
    return isPlainObject(nested) && keys.some((key) => hasOwn(nested, key))
  })
}

/** `request` with `member` inserted at byte `at`, right after an object's `{`; the client's other bytes stay as sent. */
function withMember(request: SerializedHttpRequest, at: number, member: string, objectIsEmpty: boolean): SerializedHttpRequest {
  const body = Buffer.concat([
    request.body.subarray(0, at),
    Buffer.from(objectIsEmpty ? member : `${member},`),
    request.body.subarray(at),
  ])
  return { ...request, body, headers: withContentLength(request.headers, body.length) }
}

/**
 * The byte after the `{` of the body's own `reasoning` object, the last one when the key is repeated, as parsers
 * read it. `json` is a JSON object that parsed and has one. A single pass, so a large body costs milliseconds.
 */
function reasoningStart(json: Uint8Array): number {
  let start = 0
  let depth = 0
  let key = '' // the last string at the top level: before a `{` there, that object's key
  for (let at = 0; at < json.length; at++) {
    const byte = json[at]
    if (byte === 0x22) { // a string: on to its closing quote, past escapes
      const from = at++
      while (at < json.length && json[at] !== 0x22) at += json[at] === 0x5c ? 2 : 1
      if (depth === 1) key = at - from < 64 ? JSON.parse(Buffer.from(json.subarray(from, at + 1)).toString()) as string : ''
    } else if (byte === 0x7b || byte === 0x5b) { // { [
      if (byte === 0x7b && depth === 1 && key === 'reasoning') start = at + 1
      depth++
    } else if (byte === 0x7d || byte === 0x5d) { // } ]
      depth--
    }
  }
  return start
}

/**
 * `request` with `effort` added in `protocol`'s own field, or the same object when the client
 * already made a reasoning choice or the body is not a JSON object. The body is never written
 * again: that would round a number such as a 64-bit `seed`.
 */
function addReasoningEffort(
  request: SerializedHttpRequest,
  protocol: ServiceApiProtocol,
  effort: string,
): SerializedHttpRequest {
  const body = parseJsonObject(request.body)
  if (!body || clientChoseReasoning(body)) return request
  const level = JSON.stringify(effort)
  if (!hasOwn(body, 'reasoning')) {
    return withMember(request, request.body.indexOf(0x7b) + 1, // after the body's `{`
      protocol === 'openai-responses' ? `"reasoning":{"effort":${level}}` : `"reasoning_effort":${level}`, Object.keys(body).length === 0)
  }
  const reasoning = body['reasoning']
  if (protocol !== 'openai-responses' || !isPlainObject(reasoning) || hasOwn(reasoning, 'effort')) return request
  return withMember(request, reasoningStart(request.body), `"effort":${level}`, Object.keys(reasoning).length === 0)
}

/** The client format of a create request (`POST`, query and one trailing slash ignored), or null. */
function effortRequestProtocol(request: SerializedHttpRequest): ServiceApiProtocol | null {
  if (request.method.toUpperCase() !== 'POST') return null
  const path = request.path.split('?')[0]!
  return EFFORT_REQUEST_PATHS.get(path.endsWith('/') ? path.slice(0, -1) : path) ?? null
}

export interface DefaultReasoningEffortInput {
  config: ReasoningEffortLevels | null
  /** Value of DEFAULT_REASONING_EFFORT_HEADER on the client's request. */
  header: string | undefined
  /** The model as routed (pin stripped); null uses `config.default`. */
  model: string | null
  requestProtocol: ServiceApiProtocol | null
  /** The seller's format: `selection.targetProtocol`, or the request's own on a native route. */
  targetProtocol: ServiceApiProtocol | null
  /** What the seller announces for the routed service; read only when there is a level to add. */
  capabilities: () => ServiceCapabilities | undefined
  request: SerializedHttpRequest
  /** Largest body the seller takes: a request that fits is sent without the level when adding it would not. */
  maxBodyBytes?: number
}

/**
 * The request to send and the level added to it (null: `request` is returned as is, same object).
 * A level is added only when the seller's announced `reasoningEfforts` contains exactly it.
 */
export function applyDefaultReasoningEffort(
  input: DefaultReasoningEffortInput,
): { request: SerializedHttpRequest; added: string | null } {
  const { request, requestProtocol, targetProtocol } = input
  const none = { request, added: null }
  if (!requestProtocol || effortRequestProtocol(request) !== requestProtocol) return none
  if (!targetProtocol || !EFFORT_TARGET_PROTOCOLS.has(targetProtocol)) return none
  const wanted = wantedReasoningEffort(input.config, input.model, input.header)
  if (wanted === null) return none
  const announced = input.capabilities()?.reasoningEfforts
  if (!Array.isArray(announced) || !announced.includes(wanted)) return none
  const next = addReasoningEffort(request, requestProtocol, wanted)
  if (next === request) return none
  const limit = input.maxBodyBytes ?? Infinity
  if (request.body.length <= limit && next.body.length > limit) return none
  return { request: next, added: wanted }
}
