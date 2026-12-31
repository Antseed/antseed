import { parseJsonObject } from '@antseed/api-adapter'
import { canonicalJsonStringify } from '@antseed/fingerprints'
import { createHash, createHmac } from 'node:crypto'
import { Answer } from './model-answer.js'
import { SYSTEM_PROXY_SOURCE_HEADER, UNNAMED_CLIENT_SOURCE } from './request-utils.js'

/**
 * Per-chat identity extraction for the buyer proxy.
 *
 * Coding tools stamp a stable per-conversation identifier onto every model
 * request (verified by live capture, 2026-07-21):
 *
 *   - Claude Code   header `x-claude-code-session-id`, plus the same UUID in
 *                   body `metadata.user_id` (JSON string with `session_id`).
 *   - Codex         headers `thread-id` / `session-id` (+ `originator`), plus
 *                   body `prompt_cache_key` with the same UUID. `thread-id`
 *                   is stable across resume/fork, so it wins.
 *   - OpenCode      headers `x-session-id` / `x-session-affinity`, and
 *                   `x-parent-session-id` on subagent sessions.
 *   - Any client    header `session_id`, read only when nothing above names
 *                   the session.
 *
 * Not every thread a tool opens is a chat — housekeeping (titling,
 * summarizing) runs in threads of its own. Those declare themselves; see
 * `isUserThread`.
 *
 * The buyer uses this identity to key per-chat routing overrides and the
 * conversations list shown in the desktop app.
 *
 * Detection is fully generic — no per-tool rules anywhere: intercepted
 * traffic is attributed to the System Proxy source profile, otherwise the
 * tool name comes from the `x-<tool>-session-id` header name, the `originator`
 * header value, or the User-Agent product token, in that order.
 */

export type ConversationIdentity = {
  /** Slug for the originating tool ('claude-code' | 'codex' | 'opencode' | 'unknown'). */
  tool: string
  /** Stable per-conversation key as sent by the tool. */
  sessionKey: string
  /** False when the tool named no session, and the key is made from the conversation's opening messages. */
  namedByClient: boolean
  /** Parent session for subagent traffic (OpenCode), when advertised. */
  parentSessionKey: string | null
  /** False when the tool declares this thread as its own housekeeping rather
      than a user's chat. True by default — a tool that says nothing is taken
      at face value. */
  isUserThread: boolean
}

/** Machine-generated context wrappers, which are not a user's prompt: skipped
    when looking for a chat's first genuine turn. */
const NON_PROMPT_PREFIXES = [
  '<system-reminder',
  '<environment_context',
  '<user_instructions',
  '<command-name',
  '<local-command',
  '<permissions',
  '<workspace',
]

/** Tool-injected title/summary instructions (OpenCode fires a same-session
    "Generate a title for this conversation:" request concurrently with the
    first real turn; Claude Code sends "Please write a 5-10 word title...").
    These are housekeeping, never a chat's first turn. */
const TITLE_REQUEST_PREFIXES = [
  'generate a title',
  'generate a brief title',
  'please write a 5-10 word title',
  'you write concise thread titles',
  'write a 5-10 word title',
  'write a short title',
  'summarize this conversation in a title',
  'summarize this coding conversation',
  // Claude Desktop titles each new chat from a session of its own.
  'you are coming up with a succinct title',
]

/** Some integrations prepend shared provider instructions before their title
    prompt, so the title-specific text is not at the start of the instruction
    block. These exact markers are safe to recognize in system/developer roles
    and top-level instructions; user messages still require a leading prefix. */
const TITLE_REQUEST_INSTRUCTION_MARKERS = [
  'you are a helper that generates concise session titles for a session picker',
]

/** Injected project-doc blobs — Codex sends AGENTS.md / CLAUDE.md contents
    as a user message ("# AGENTS.md instructions for <cwd> ..."). Like title
    requests these are never a chat's first turn; matched against the
    tag-stripped text so a wrapper can't hide the doc header. */
const INSTRUCTION_DOC_PATTERN = /^#*\s*(agents|claude|gemini)\.md\b/i
const RECOMMENDED_PLUGINS_PATTERN = /^here is a list of plugins that are available but not installed\b/i

function getHeader(headers: Record<string, string>, name: string): string {
  const direct = headers[name]
  if (typeof direct === 'string') return direct
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key] ?? ''
  }
  return ''
}

/** True for API paths that carry a user conversation turn. */
export function isCompletionRequestPath(path: string): boolean {
  const clean = (path.split('?')[0] ?? '').replace(/\/+$/, '')
  return clean.endsWith('/messages')
    || clean.endsWith('/chat/completions')
    || clean.endsWith('/completions')
    || clean.endsWith('/responses')
}

const TOOL_SESSION_HEADER = /^x-(.+)-session-id$/

/**
 * Tools that stamp `x-<tool>-session-id` (e.g. Claude Code's
 * `x-claude-code-session-id`) are identified generically from the header
 * name itself — a new tool following the convention needs no code change.
 * `x-parent-session-id` is the subagent parent pointer, not a tool name.
 */
function toolSessionHeader(headers: Record<string, string>): { tool: string; sessionKey: string } | null {
  for (const name of Object.keys(headers)) {
    const match = TOOL_SESSION_HEADER.exec(name.toLowerCase())
    const tool = match?.[1] ?? ''
    if (!tool || tool === 'parent') continue
    const value = headers[name]
    if (typeof value === 'string' && value.trim().length > 0) {
      return { tool, sessionKey: value.trim() }
    }
  }
  return null
}

/**
 * Whether the tool considers this thread a user's chat, read off any
 * `*-turn-metadata` header. Codex sends `x-codex-turn-metadata` with
 * `thread_source: "user"` for a chat and `"system"` for the threads it opens
 * for itself — titling a new chat runs in one, under a thread-id of its own.
 * Silence means user: a chat wrongly hidden is worse than one wrongly listed.
 */
function isUserThread(headers: Record<string, string>): boolean {
  for (const name of Object.keys(headers)) {
    if (!name.toLowerCase().endsWith('-turn-metadata')) continue
    const raw = headers[name]
    if (typeof raw !== 'string' || raw.length === 0) continue
    let source: unknown
    try {
      source = (JSON.parse(raw) as Record<string, unknown>)['thread_source']
    } catch { continue }
    if (typeof source === 'string' && source.length > 0) return source === 'user'
  }
  return true
}

/** Normalize a client identifier into a display-safe slug. */
function slugifyTool(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '')
}

/**
 * Fully generic client identity — no per-tool rules. The `originator` header
 * names the originating client when present (e.g. Codex sends its client id
 * there); otherwise the User-Agent product token (the part before the first
 * `/`) identifies the client, the same way HTTP intends it to.
 */
function systemProxySource(headers: Record<string, string>): string {
  return slugifyTool(getHeader(headers, SYSTEM_PROXY_SOURCE_HEADER))
}

function detectTool(headers: Record<string, string>): string {
  const originator = slugifyTool(getHeader(headers, 'originator'))
  if (originator) return originator
  const userAgent = getHeader(headers, 'user-agent').trim()
  const product = userAgent.split(/[/\s]/, 1)[0] ?? ''
  return slugifyTool(product) || 'unknown'
}

function sessionKeyFromBody(body: Record<string, unknown> | null): string {
  if (!body) return ''
  const cacheKey = body['prompt_cache_key']
  if (typeof cacheKey === 'string' && cacheKey.trim().length > 0) return cacheKey.trim()
  const metadata = body['metadata']
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const userId = (metadata as Record<string, unknown>)['user_id']
    if (typeof userId === 'string' && userId.length > 0) {
      // Claude Code packs a JSON object into the string; prefer its session_id.
      try {
        const parsed = JSON.parse(userId) as Record<string, unknown>
        if (typeof parsed['session_id'] === 'string' && parsed['session_id'].length > 0) {
          return parsed['session_id']
        }
      } catch { /* plain string user_id */ }
      return userId
    }
  }
  return ''
}

/**
 * Some OpenAI-compatible clients identify themselves but do not expose their
 * internal conversation id on the wire. Build a deterministic fallback from
 * the stable request prefix through the first genuine user turn, so appended
 * assistant/tool history does not change the key on later requests.
 */
function syntheticSessionKeyFromBody(body: Record<string, unknown> | null): string {
  if (!body) return ''
  const candidates = [body['messages'], body['input']]
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue
    for (let index = 0; index < candidate.length; index++) {
      const item = candidate[index]
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const record = item as Record<string, unknown>
      if (record['role'] !== 'user') continue
      const isGenuineTurn = textFromContent(record['content'] ?? record['text']).some((raw) => {
        const text = normalizeConversationText(raw)
        if (!text || looksLikeMachineContext(text) || looksLikeTitleRequest(text)) return false
        const stripped = stripMarkup(text)
        return stripped.length > 0 && !INSTRUCTION_DOC_PATTERN.test(stripped)
      })
      if (!isGenuineTurn) continue
      const stablePrefix = JSON.stringify(candidate.slice(0, index + 1))
      return `synthetic-${createHash('sha256').update(stablePrefix).digest('hex').slice(0, 32)}`
    }
  }
  return ''
}

/** The client tool a request's headers tell of, and the session in the tool's own header when it sent one. */
function resolveClientTool(headers: Record<string, string>): { tool: string; namesClient: boolean; sessionKey: string | undefined } {
  const named = toolSessionHeader(headers)
  const source = systemProxySource(headers)
  const detectedTool = named?.tool || detectTool(headers)
  // Older tunnel gateways stamped every request as `public-tunnel`. Cursor's
  // User-Agent is the only client identity it sends, so let that refine the
  // generic tunnel source while preserving named System Proxy profiles.
  const isCursor = detectedTool === 'cursor'
  const namedSource = source !== UNNAMED_CLIENT_SOURCE && source.length > 0
  return {
    tool: isCursor && !namedSource ? 'cursor' : source || detectedTool,
    // That source says a gateway forwarded the call, not which client made it: a
    // plain SDK call through a gateway is no chat, as when it comes directly.
    namesClient: namedSource || isCursor || slugifyTool(getHeader(headers, 'originator')).length > 0,
    sessionKey: named?.sessionKey,
  }
}

/**
 * The client tool's slug, from the same headers conversation identity reads,
 * even when the request carries no session to key on.
 */
export function requestClientTool(headers: Record<string, string>): string {
  return resolveClientTool(headers).tool
}

/** Header some upstreams route a conversation to its prompt cache by (the Codex backend among them). */
export const UPSTREAM_SESSION_HEADER = 'session_id'

/** Headers that name a session whatever the tool, the first one sent first. */
const SESSION_HEADERS = ['thread-id', 'session-id', 'x-session-id', 'x-session-affinity']

/** Whether a header can say which session a request belongs to: any that `extractConversationIdentity` reads it from. */
export function isSessionHeader(name: string): boolean {
  const lower = name.toLowerCase()
  // `x-parent-session-id` has the shape of a tool's own header.
  return lower === UPSTREAM_SESSION_HEADER || SESSION_HEADERS.includes(lower) || TOOL_SESSION_HEADER.test(lower)
}

/**
 * Extract the conversation identity from a completion request, or null when
 * the tool sent nothing to key on. `parsedBody` is the request body as a JSON
 * object when available (callers usually have it parsed already).
 */
export function extractConversationIdentity(
  headers: Record<string, string>,
  parsedBody: Record<string, unknown> | null,
): ConversationIdentity | null {
  const { tool, namesClient, sessionKey: toolSessionKey } = resolveClientTool(headers)
  const namedKey = toolSessionKey
    || SESSION_HEADERS.map((name) => getHeader(headers, name)).find((value) => value)
    || sessionKeyFromBody(parsedBody)
    || getHeader(headers, UPSTREAM_SESSION_HEADER).trim()
  const trimmed = (namedKey || (namesClient ? syntheticSessionKeyFromBody(parsedBody) : '')).trim()
  if (!trimmed) return null
  const parent = getHeader(headers, 'x-parent-session-id').trim()
  return {
    tool,
    sessionKey: trimmed,
    namedByClient: Boolean(namedKey),
    parentSessionKey: parent.length > 0 ? parent : null,
    isUserThread: isUserThread(headers),
  }
}

/** What a derived session id is bound to, so no two buyers, or two API keys of a gateway, derive the same one. */
export type SessionHashScope = {
  /** Random bytes the buyer makes at start. In memory only: never stored, logged or sent. */
  secret: Uint8Array
  /** The buyer identity (wallet) the request pays from; null for the default one. */
  buyerIdentity: string | null
  /** The gateway API key the request came with; null for a direct call. */
  keyScope: string | null
}

const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text'])

/** Content as tagged parts: a string and a text part hash the same, any other part as it is, a cache marker not at all. */
function messageContent(content: unknown): Array<[string, unknown]> {
  if (content === undefined || content === null) return []
  return (Array.isArray(content) ? content : [content]).map((part): [string, unknown] => {
    if (typeof part === 'string') return ['text', part]
    if (!part || typeof part !== 'object') return ['part', part]
    const { cache_control: _, ...rest } = part as Record<string, unknown>
    const { text, type } = rest
    return typeof text === 'string' && (type === undefined || TEXT_PART_TYPES.has(type as string)) ? ['text', text] : ['part', rest]
  })
}

/**
 * What the model produced as the answer a client sends back (`Answer`), so an
 * older tool call written otherwise is still the same history. A message as its
 * role, content, participant name and tool calls; any other item as it is.
 */
function messageItem(item: unknown): unknown {
  if (isModelItem(item)) {
    const answer = new Answer()
    answer.add(item)
    const digest = answer.digest()
    if (digest !== null) return { answer: digest }
  }
  const message = item && typeof item === 'object' ? item as Record<string, unknown> : null
  return typeof message?.['role'] === 'string'
    ? [message['role'], messageContent(message['content']), message['name'] ?? null, message['tool_calls'] ?? null]
    : { item }
}

/** The session the buyer derives for a request that names none. */
export type DerivedSession = {
  /** The upstream `session_id`. */
  id: string
  /** A running digest of the request's messages, one entry after each from the opening (the first user message) on. */
  history: string[]
  /** Those messages, one for each `history` entry. */
  items: unknown[]
}

const isUserMessage = (item: unknown): boolean => (item as Record<string, unknown> | null)?.['role'] === 'user'

/** Whether the model produced an item. A Responses item with no role did, unless it is an input: that way a new kind of tool call counts too. */
export function isModelItem(item: unknown): boolean {
  const { role, type } = (item ?? {}) as Record<string, unknown>
  if (typeof role === 'string') return role === 'assistant'
  return typeof type === 'string' && type !== 'message' && type !== 'mcp_approval_response' && !type.endsWith('_output')
}

/** By which field a Responses request continues what its seller stored, and the response it names, if it names one. */
export type StoredContinuation = { field: 'previous_response_id'; responseId: string } | { field: 'conversation'; responseId: null }

/** Set for a Responses request that holds only the new turn itself; null for any other request. */
export function storedContinuation(body: Record<string, unknown> | null): StoredContinuation | null {
  const responseId = body?.['previous_response_id']
  if (typeof responseId === 'string' && responseId) return { field: 'previous_response_id', responseId }
  return body?.['conversation'] ? { field: 'conversation', responseId: null } : null
}

/**
 * Whether an item of a Responses `input` names something stored instead of being
 * sent whole: an `item_reference`, whose type may be left out, a generated
 * image without its data, an item with a stored file or container in it, or a
 * list of tools found by a search with one that uses something stored. The only other
 * item that may leave out its type is a message, which has a role and content.
 * What is no item at all counts too: nothing tells what an upstream makes of it.
 */
function isStoredItem(item: unknown): boolean {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return true
  const { type, id, role, content, result, tools } = item as Record<string, unknown>
  if (type != null && typeof type !== 'string') return true
  const namesItem = type
    ? type === 'item_reference' || (type === 'image_generation_call' && (typeof result !== 'string' || !result))
    : id != null && (typeof role !== 'string' || !role || content == null)
  if (namesItem) return true
  // The tools a search found are read as a request's own `tools` are: what a client's tool says is its own.
  return type === 'tool_search_output' ? namesFile({ ...item, tools: null }) || namesResource(tools, 0, true) : namesFile(item)
}

/** Deeper than any input item goes. */
const MAX_ITEM_DEPTH = 100
/** Annotations that say which file an answer cites; the text itself is sent whole, and nothing is read from the file. */
const FILE_CITATIONS = new Set<unknown>(['file_citation', 'container_file_citation', 'file_path'])

/** A tool that makes its own container may go on in the one an earlier call names, so that is no less stored than a file. */
const ITEM_ID_FIELDS = new Set(['file_id', 'container_id'])

/**
 * What the `file_id` or `container_id` of an object is: a `file` to read; the `source` of a text
 * that is sent whole, from which nothing is read, as in the `result` of a file
 * search, whose `attributes` are the client's own; or one of the `fields` a
 * JSON Schema describes.
 */
type FileIdMeaning = 'file' | 'source' | 'result' | 'fields'

/** Whether the entries of a list can be the sources of a text: the citations of an answer, and the results of a file search that is done. */
function listsSources({ type, status }: Record<string, unknown>, name: string, depth: number): boolean {
  return (name === 'annotations' && type === 'output_text')
    || (name === 'results' && depth === 0 && type === 'file_search_call' && status === 'completed')
}

function entryMeaning(entry: unknown, list: string): FileIdMeaning {
  const { type, text } = (entry ?? {}) as Record<string, unknown>
  if (list === 'annotations') return FILE_CITATIONS.has(type) ? 'source' : 'file'
  return type === undefined && typeof text === 'string' ? 'result' : 'file'
}

/**
 * Whether `value` names a file or container an upstream stored: a `file_id` at
 * any depth, as in a file or image of a message's content or of a tool's
 * output, or a `container_id`, as in a code interpreter's call. What is nested
 * too deep to read counts too.
 */
function namesFile(value: unknown, depth = 0, fileId: FileIdMeaning = 'file'): boolean {
  if (!value || typeof value !== 'object') return false
  if (depth > MAX_ITEM_DEPTH) return true
  if (Array.isArray(value)) return value.some((entry) => namesFile(entry, depth + 1))
  return Object.entries(value).some(([name, field]: [string, unknown]) => {
    const isId = ITEM_ID_FIELDS.has(name)
    if (isId && Array.isArray(field)) return true
    if (isId && typeof field !== 'object') return field !== '' && fileId !== 'source' && fileId !== 'result' && !(fileId === 'fields' && typeof field === 'boolean')
    if (Array.isArray(field) && listsSources(value as Record<string, unknown>, name, depth)) {
      return field.some((entry) => namesFile(entry, depth + 2, entryMeaning(entry, name)))
    }
    if (fileId === 'result' && name === 'attributes') return namesFile(field, depth + 1, 'source')
    return namesFile(field, depth + 1, name === 'properties' ? 'fields' : 'file')
  })
}

/** Tools that bring all they use: the client runs them, or a server the request names. Their fields are the client's own. */
const SELF_CONTAINED_TOOLS = new Set<unknown>(['function', 'custom', 'mcp'])
/** Fields of the tools an upstream runs itself that name what its account stored. */
const RESOURCE_FIELDS = new Set(['file_id', 'file_ids', 'vector_store_ids', 'container_id', 'skill_id'])

/**
 * Whether one of a request's `tools` uses what an upstream stored: a file, a
 * vector store, a container or a skill, at any depth. A `container` is an id
 * when it is text, and else says how to make one. What is nested too deep to
 * read counts too.
 */
function namesResource(value: unknown, depth: number, isTool: boolean): boolean {
  if (!value || typeof value !== 'object') return false
  if (depth > MAX_ITEM_DEPTH) return true
  if (Array.isArray(value)) return value.some((entry) => namesResource(entry, depth + 1, isTool))
  if (isTool && SELF_CONTAINED_TOOLS.has((value as Record<string, unknown>)['type'])) return false
  return Object.entries(value).some(([name, field]: [string, unknown]) => {
    const isId = RESOURCE_FIELDS.has(name) || (name === 'container' && typeof field === 'string')
    if (isId) return Array.isArray(field) ? field.length > 0 : Boolean(field)
    return namesResource(field, depth + 1, name === 'tools')
  })
}

/**
 * The field by which a Responses request may use what an upstream stored, or
 * null. Wider than `storedContinuation`, for a gateway whose keys share one
 * upstream account: any value counts, and so does a body or an input that
 * can't be read, which could name anything. `previous_response_id` only when
 * it is the only one: a key may use that one, for a response of its own.
 */
export function storedReference(body: Record<string, unknown> | null): 'body' | 'conversation' | 'input' | 'tools' | 'prompt' | 'previous_response_id' | null {
  if (!body) return 'body'
  if (body['conversation']) return 'conversation'
  const input = body['input'] ?? ''
  if (Array.isArray(input) ? input.some(isStoredItem) : typeof input !== 'string') return 'input'
  if (namesResource(body['tools'], 0, true)) return 'tools'
  if ((body['prompt'] as { id?: unknown } | null | undefined)?.id) return 'prompt'
  return body['previous_response_id'] ? 'previous_response_id' : null
}

/**
 * The upstream session of a request that has no conversation identity (a plain
 * SDK call), or null. Such a request is never a tracked chat, and separate
 * calls can share one opening, so the id says nothing about who continues whom.
 *
 * The id is an HMAC, under the buyer's secret, of the conversation's opening:
 * `instructions`, `system`, and the messages through the first user message
 * (a string `input` is one user message). The opening stays the same as the
 * conversation grows, and a message is read by content, not by shape: a client
 * may send its first turn back as a text part or without the cache marker it
 * had. The model and the tools are left out, so a conversation keeps its
 * session when they change. None for a stored Responses conversation
 * (`previous_response_id`, `conversation`), whose body holds only the new
 * turn, and none when a message can't be serialized (nested too deep): the
 * request goes out without one.
 */
export function deriveSession(body: Record<string, unknown>, scope: SessionHashScope): DerivedSession | null {
  if (storedContinuation(body)) return null
  const input = body['input']
  const messages = [body['messages'], typeof input === 'string' ? [{ role: 'user', content: input }] : input]
    .find((list): list is unknown[] => Array.isArray(list) && list.some(isUserMessage))
  if (!messages) return null
  try {
    const start = messages.findIndex(isUserMessage)
    const history: string[] = []
    let digest = ''
    for (const [index, item] of messages.entries()) {
      digest = createHash('sha256').update(digest).update(canonicalJsonStringify(messageItem(item))).digest('base64')
      if (index >= start) history.push(digest)
    }
    const opening = canonicalJsonStringify([scope.buyerIdentity ?? '', scope.keyScope, body['instructions'] ?? null, messageContent(body['system']), history[0]])
    return {
      id: `synthetic-${createHmac('sha256', scope.secret).update(opening).digest('hex').slice(0, 32)}`,
      history,
      items: messages.slice(start),
    }
  } catch {
    return null
  }
}

/**
 * The request's headers with `sessionKey` (the conversation's own key, or a
 * derived one) as `session_id`, unless the client sent one. Clients name their
 * session id differently (see the top of this file), and a reverse proxy in
 * front of a gateway may drop header names with underscores (Caddy does by
 * default), so the buyer sets it itself.
 */
export function withUpstreamSessionHeader(
  headers: Record<string, string>,
  sessionKey: string,
): Record<string, string> {
  if (getHeader(headers, UPSTREAM_SESSION_HEADER).trim()) return headers
  return { ...headers, [UPSTREAM_SESSION_HEADER]: sessionKey }
}

function looksLikeMachineContext(text: string): boolean {
  const start = text.trimStart().toLowerCase()
  return NON_PROMPT_PREFIXES.some((prefix) => start.startsWith(prefix))
    || looksLikeCursorEnvironment(start)
}

function looksLikeCursorEnvironment(text: string): boolean {
  const normalized = text.trimStart().toLowerCase().replace(/\s+/g, ' ')
  return (normalized.startsWith('os version:') || /^<user_info(?:\s[^>]*)?>\s*os version:/.test(normalized))
    && normalized.includes(' shell:')
}

function normalizeConversationText(text: string): string {
  if (isDiscardedConversationContext(text)) return ''
  const cursorQuery = /<user_query(?:\s[^>]*)?>([\s\S]*?)<\/user_query>/i.exec(text)?.[1]
  return (cursorQuery ?? text).trim()
}

function isDiscardedConversationContext(text: string): boolean {
  return looksLikeCursorEnvironment(text) || looksLikeRecommendedPlugins(text)
}

function looksLikeRecommendedPlugins(text: string): boolean {
  const normalized = text
    .replace(/<\/?recommended_plugins(?:\s[^>]*)?>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return RECOMMENDED_PLUGINS_PATTERN.test(normalized)
}

function looksLikeTitleRequest(text: string): boolean {
  const start = text.trimStart().toLowerCase()
  return TITLE_REQUEST_PREFIXES.some((prefix) => start.startsWith(prefix))
}

function containsKnownTitleInstructionMarker(text: string): boolean {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ').trim()
  return TITLE_REQUEST_INSTRUCTION_MARKERS.some((marker) => normalized.includes(marker))
}

/** Strip XML-ish tags (prompts often open with wrappers like `<session>`)
    and the whitespace around the text. */
function stripMarkup(text: string): string {
  return text.replace(/<\/?[a-zA-Z][^<>]{0,120}>/g, ' ').trim()
}

function textFromContent(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  const texts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    const type = typeof record['type'] === 'string' ? record['type'] : ''
    if (type && type !== 'text' && type !== 'input_text') continue
    if (typeof record['text'] === 'string') texts.push(record['text'])
  }
  return texts
}

function userTextsFromMessageList(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const texts: string[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (record['role'] !== 'user') continue
    texts.push(...textFromContent(record['content']))
  }
  return texts
}

function instructionTextsFromMessageList(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const texts: string[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (record['role'] !== 'system' && record['role'] !== 'developer') continue
    texts.push(...textFromContent(record['content']))
  }
  return texts
}

/**
 * True when the request is a tool's title/summary housekeeping turn rather
 * than a chat turn. Exact known helper markers may appear in instruction
 * roles; generic title phrasing must be the *leading* user message.
 *
 * Keyed on the first message because OpenCode sends
 * `[{"Generate a title for this conversation:"}, ...the real conversation]`,
 * so the conversation being titled is in the body too; a genuine turn never
 * opens with the instruction.
 *
 * These ride the chat's own session id (OpenCode fires one concurrently with
 * the first real turn) and tools send them on their own "small" model, so
 * without this the first model to touch a brand-new chat is the tool's title
 * model — and that becomes the chat's pin, outranking the selected model for
 * the rest of the session.
 */
export function isTitleGenerationRequest(
  parsedBody: Record<string, unknown> | null,
): boolean {
  if (!parsedBody) return false
  const instructions = parsedBody['instructions']
  const instructionCandidates: string[] = typeof instructions === 'string'
    ? [instructions]
    : []
  instructionCandidates.push(...instructionTextsFromMessageList(parsedBody['messages']))
  instructionCandidates.push(...instructionTextsFromMessageList(parsedBody['input']))
  if (instructionCandidates.some(containsKnownTitleInstructionMarker)) return true

  const candidates: string[] = []
  candidates.push(...userTextsFromMessageList(parsedBody['messages']))
  const input = parsedBody['input']
  if (typeof input === 'string') candidates.push(input)
  else candidates.push(...userTextsFromMessageList(input))

  const first = candidates.find((text) => text.trim().length > 0)
  return first !== undefined && looksLikeTitleRequest(first)
}

/** The session a request's chat is tracked under: a subagent's requests roll up into the parent chat. */
export function trackedSessionKey(identity: ConversationIdentity): string {
  return identity.parentSessionKey ?? identity.sessionKey
}

/**
 * True when the request carries earlier turns of its conversation: a
 * `previous_response_id`, or an assistant message or tool call in Anthropic or
 * OpenAI `messages` or Responses `input` that something follows. A trailing
 * assistant message is a prefill of this turn's answer, not an earlier turn.
 */
export function hasEarlierTurns(parsedBody: Record<string, unknown> | null): boolean {
  if (!parsedBody) return false
  const previousResponseId = parsedBody['previous_response_id']
  if (typeof previousResponseId === 'string' && previousResponseId.length > 0) return true
  return [parsedBody['messages'], parsedBody['input']].some((list) => Array.isArray(list) && list.some((item, index) => {
    if (index === list.length - 1 || !item || typeof item !== 'object') return false
    const { role, type } = item as Record<string, unknown>
    return role === 'assistant' || type === 'function_call' || type === 'function_call_output'
  }))
}

/** Convenience: parse a raw body for identity extraction. */
export function parseRequestBodyObject(body: Uint8Array, headers: Record<string, string>): Record<string, unknown> | null {
  return isJsonRequest(headers) && body.length > 0 ? parseJsonObject(body) : null
}

/** Whether the buyer reads a request's body for its conversation. */
export function isJsonRequest(headers: Record<string, string>): boolean {
  return getHeader(headers, 'content-type').toLowerCase().includes('application/json')
}
