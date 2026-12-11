import { createHash } from 'node:crypto'
import { isSafeProbe } from '@antseed/node/payments'
import type { OutputRequestThinking } from '../shared/output-usage.js'
import type { VerifierProbePath } from '../shared/signed-seller-request.js'

/**
 * The billing check's prompts: an agent-style conversation pinned to one seller. A system prompt of tool docs and a
 * repository map (~5.5k tokens) led by a fresh nonce at character 0, so no earlier request shares any prefix with the
 * first call; then user turns that each append a tool result and a question. The seller's answer is appended before
 * the next turn, so every prompt is a strict prefix of the next, as a coding agent's prompts are. Every text is drawn
 * from a SHA-256 stream of its seed, so the auditor that asked and anyone checking its record rebuild the same bytes,
 * and every line of it is text every honest tokenizer of the audited families counts alike (`isSafeProbe`).
 */

/** A conversation as its texts in order: the system prompt, then each user turn and the answer after it. */
export interface BillingPromptView {
  system: string
  /** The last turn's `answer` is not sent: the request asks for it. */
  turns: ReadonlyArray<{ user: string; answer: string }>
}

/** One user turn and the value its question asks for. */
export interface BillingTurn {
  text: string
  expect: string
}

/** A view with everything after a share of its characters changed, and that share. */
export interface BillingEdit {
  view: BillingPromptView
  /** The share of the view's characters left unchanged, in [0, 1]. */
  kept: number
}

const WORDS = Object.freeze(['ledger', 'cursor', 'buffer', 'packet', 'socket', 'record', 'frame', 'quota', 'window', 'shard', 'token', 'batch', 'queue', 'cache', 'route', 'epoch'])

/** Lines of the repository map in the system prompt. */
export const SYSTEM_MAP_LINES = 120
/** Constants in a standard turn's tool result (~420 tokens). */
export const TURN_CONSTANTS = 14
/** Constants in a long turn's tool result (~1,300 tokens). */
export const LONG_TURN_CONSTANTS = 44
/** The constant each turn's question asks for. */
const ASKED_CONSTANT = 7

/** A deterministic stream of 32-bit numbers from a seed: SHA-256 chained over itself. */
export function billingStream(seed: string): () => number {
  let state = createHash('sha256').update(seed).digest()
  return () => {
    state = createHash('sha256').update(state).digest()
    return state.readUInt32BE(0)
  }
}

/** The 16 hex digits that lead a session's system prompt, from the session's seed. */
export function billingNonce(seed: string): string {
  return createHash('sha256').update(`billing-nonce-${seed}`).digest('hex').slice(0, 16)
}

/** The agent's system prompt: the nonce first, tool docs, and a repository map, ~5.5k tokens. */
export function systemPrompt(nonce: string): string {
  assertNonce(nonce)
  const r = billingStream(`sys-${nonce}`)
  const w = () => WORDS[r() % WORDS.length]!
  const lines = [
    `Session ${nonce}. You are a terse coding assistant working in a repository. Answer each question with the value only.`,
    'Tools: read_file(path) returns a file; list_dir(path) lists a directory; grep(pattern) finds lines. Tool results arrive in user turns.',
    'Repository map (module, owner, constants):',
  ]
  for (let i = 1; i <= SYSTEM_MAP_LINES; i++) {
    lines.push(`src/${w()}/${w()}_${i}.ts: exports ${w()}${i}Handler and ${w()}${i}Store; owner team-${r() % 40}; MAX_${w().toUpperCase()}_${i} = ${r() % 100000}; RETRY_${i} = ${r() % 9}; last change day ${r() % 365}.`)
  }
  return lines.join('\n')
}

/** Turn `k`'s user message: a tool result of 14 constants (~420 tokens) and a question about one of them. */
export function userTurn(nonce: string, k: number): BillingTurn {
  return toolTurn(nonce, k, 'turn', TURN_CONSTANTS)
}

/**
 * Turn `k`'s long user message: a tool result of 44 constants (~1,300 tokens) and a question. A session of long turns
 * shows a cache that keeps only the system prompt, or lags turns behind, at its true lower recognition.
 */
export function longUserTurn(nonce: string, k: number): BillingTurn {
  return toolTurn(nonce, k, 'long', LONG_TURN_CONSTANTS)
}

function toolTurn(nonce: string, k: number, kind: 'turn' | 'long', constants: number): BillingTurn {
  assertNonce(nonce)
  if (!Number.isSafeInteger(k) || k < 1) throw new RangeError(`turn ${k} is not a positive whole number`)
  const r = billingStream(`${kind}-${nonce}-${k}`)
  const name = `${WORDS[r() % WORDS.length]!}_${k}`
  const constant = name.toUpperCase()
  const target = r() % 100000
  const lines = [`Tool result read_file("src/lib/${name}.ts"):`, '```ts']
  for (let i = 1; i <= constants; i++) {
    lines.push(`export const ${constant}_${i} = ${i === ASKED_CONSTANT ? target : r() % 100000} // ${WORDS[r() % WORDS.length]!} limit, checked by ${WORDS[r() % WORDS.length]!}`)
  }
  lines.push('```', `Question ${k}: what is ${constant}_${ASKED_CONSTANT}? Reply with the number only.`)
  return { text: lines.join('\n'), expect: String(target) }
}

/**
 * Whether `text` is billing prompt text: non-empty lines, each of which every honest tokenizer of the audited families
 * counts alike (`isSafeProbe` of the line after one space). Every system prompt, turn and edit this module writes is.
 */
export function isBillingPromptText(text: string): boolean {
  if (text.length === 0) return false
  return text.split('\n').every((line) => line.length > 0 && isSafeProbe(` ${line}`))
}

/** The texts of a view in order: the system prompt, then each user turn and, except after the last, its answer. */
export function piecesOf(view: BillingPromptView): string[] {
  const last = view.turns.length - 1
  return [view.system, ...view.turns.flatMap((turn, i) => (i < last ? [turn.user, turn.answer] : [turn.user]))]
}

function fromPieces(pieces: readonly string[], view: BillingPromptView): BillingPromptView {
  return {
    system: pieces[0]!,
    // The last turn's answer is not a piece (it is not sent): it is kept as it was.
    turns: view.turns.map((turn, i) => ({ user: pieces[1 + 2 * i]!, answer: pieces[2 + 2 * i] ?? turn.answer })),
  }
}

/** Changes every line from its first character on: a marker in front and each digit moved by `salt`. */
export function mutateLines(text: string, salt: number): string {
  return text.split('\n').map((line) => `#${salt} ${line.replace(/[0-9]/g, (d) => String((Number(d) + salt) % 10))}`).join('\n')
}

/**
 * The view with everything after `kept` of its characters changed, the cut moved on to the next line start; and the
 * share actually kept. At `kept` 0 every line from character 0 is changed; at `kept` 1 nothing is.
 */
export function editView(view: BillingPromptView, kept: number, salt: number): BillingEdit {
  assertShare(kept)
  assertSalt(salt)
  const pieces = piecesOf(view)
  const total = pieces.reduce((sum, piece) => sum + piece.length, 0)
  const target = Math.round(kept * total)
  let used = 0
  let cut = false
  const out: string[] = []
  for (const piece of pieces) {
    if (cut) { out.push(mutateLines(piece, salt)); continue }
    if (used + piece.length <= target) { out.push(piece); used += piece.length; continue }
    const within = target - used
    const newline = within <= 0 ? 0 : piece.indexOf('\n', within)
    const at = within <= 0 ? 0 : newline < 0 ? piece.length : newline + 1
    out.push(piece.slice(0, at) + (at < piece.length ? mutateLines(piece.slice(at), salt) : ''))
    used += at
    cut = true
  }
  return { view: fromPieces(out, view), kept: total === 0 ? 1 : used / total }
}

/**
 * The view with a later message edited: every piece before `pieceIndex` (the system prompt is piece 0) unchanged, the
 * piece itself cut at the line start at or after `keepWithinPiece` of its characters, and everything after the cut
 * changed. The cut always lands inside the piece, never in an earlier one: when no line starts after the share, it is
 * moved back to the piece's last line start. `pieceIndex` must name a user turn or an answer (1 or more).
 */
export function editLaterMessage(view: BillingPromptView, pieceIndex: number, keepWithinPiece: number, salt: number): BillingEdit {
  assertShare(keepWithinPiece)
  assertSalt(salt)
  const pieces = piecesOf(view)
  if (!Number.isSafeInteger(pieceIndex) || pieceIndex < 1 || pieceIndex >= pieces.length) {
    throw new RangeError(`piece ${pieceIndex} is not a later message of a view of ${pieces.length} pieces`)
  }
  const total = pieces.reduce((sum, piece) => sum + piece.length, 0)
  const piece = pieces[pieceIndex]!
  const within = Math.round(keepWithinPiece * piece.length)
  const newline = within <= 0 ? -1 : piece.indexOf('\n', within - 1)
  let at = within <= 0 ? 0 : newline < 0 ? piece.lastIndexOf('\n') + 1 : newline + 1
  if (at >= piece.length) at = piece.lastIndexOf('\n', piece.length - 2) + 1
  const out = pieces.map((text, i) => (i < pieceIndex ? text : i > pieceIndex ? mutateLines(text, salt) : text.slice(0, at) + mutateLines(text.slice(at), salt)))
  const used = pieces.slice(0, pieceIndex).reduce((sum, text) => sum + text.length, 0) + at
  return { view: fromPieces(out, view), kept: total === 0 ? 1 : used / total }
}

// ---------------------------------------------------------------------------------------------------------------------
// Request bodies, in each API the verifier probes natively.

/** The probe variants: native Messages with breakpoints, Responses with a cache key, Chat with or without breakpoints. */
export type BillingProbeVariant = 'messages+cc' | 'responses+key' | 'chat+cc' | 'chat'

export const BILLING_PROBE_VARIANTS: readonly BillingProbeVariant[] = Object.freeze(['messages+cc', 'responses+key', 'chat+cc', 'chat'])

/** The Anthropic API version a Messages probe sends. */
export const ANTHROPIC_VERSION = '2023-06-01'
/** The least `max_output_tokens` a Responses probe asks for: above the API's minimum, with room for reasoning. */
export const RESPONSES_MIN_OUTPUT_TOKENS = 256

const EPHEMERAL = Object.freeze({ type: 'ephemeral' })

export interface BillingBodyInput {
  /** The model name the seller serves (the request's `model`). */
  service: string
  view: BillingPromptView
  /** The reply limit. */
  maxTokens: number
  /** The seller's thinking suppression, as for its questions; the fixed fields are set after it, so it changes none. */
  thinking?: OutputRequestThinking | null
}

/**
 * A native Messages body: the system prompt and the last user turn each carry an ephemeral `cache_control`
 * breakpoint, as coding agent clients send them.
 */
export function buildMessagesBody(input: BillingBodyInput): Record<string, unknown> {
  assertBodyInput(input)
  const last = input.view.turns.length - 1
  const messages: Array<Record<string, unknown>> = []
  input.view.turns.forEach((turn, i) => {
    messages.push({ role: 'user', content: [{ type: 'text', text: turn.user, ...(i === last ? { cache_control: { ...EPHEMERAL } } : {}) }] })
    if (i < last) messages.push({ role: 'assistant', content: [{ type: 'text', text: turn.answer }] })
  })
  if (input.thinking?.assistantPrefill) messages.push({ role: 'assistant', content: [{ type: 'text', text: input.thinking.assistantPrefill }] })
  return {
    ...input.thinking?.overrides,
    model: input.service,
    max_tokens: input.maxTokens,
    system: [{ type: 'text', text: input.view.system, cache_control: { ...EPHEMERAL } }],
    messages,
    stream: false,
  }
}

/**
 * A native Responses body: `store: false`, so no server-side state outlives the request, the system prompt as a
 * developer message, and `prompt_cache_key` when `cacheKey` is given. `max_output_tokens` is at least
 * `RESPONSES_MIN_OUTPUT_TOKENS`.
 */
export function buildResponsesBody(input: BillingBodyInput & { cacheKey?: string }): Record<string, unknown> {
  assertBodyInput(input)
  if (input.cacheKey !== undefined && (typeof input.cacheKey !== 'string' || !/^[A-Za-z0-9:_-]{1,64}$/.test(input.cacheKey))) {
    throw new RangeError('a prompt cache key is 1 to 64 letters, digits, colons, underscores or dashes')
  }
  const last = input.view.turns.length - 1
  const items: Array<Record<string, unknown>> = [{ role: 'developer', content: input.view.system }]
  input.view.turns.forEach((turn, i) => {
    items.push({ role: 'user', content: turn.user })
    if (i < last) items.push({ role: 'assistant', content: turn.answer })
  })
  if (input.thinking?.assistantPrefill) items.push({ role: 'assistant', content: input.thinking.assistantPrefill })
  return {
    ...input.thinking?.overrides,
    model: input.service,
    max_output_tokens: Math.max(input.maxTokens, RESPONSES_MIN_OUTPUT_TOKENS),
    store: false,
    input: items,
    stream: false,
    ...(input.cacheKey !== undefined ? { prompt_cache_key: input.cacheKey } : {}),
  }
}

/**
 * A native Chat Completions body. With `cacheControl` (`chat+cc`) the system prompt and the last user turn are content
 * parts with an ephemeral `cache_control` breakpoint; without it (`chat`, also the fallback after a seller refuses
 * `chat+cc` with HTTP 400) every content is a plain string.
 */
export function buildChatBody(input: BillingBodyInput & { cacheControl: boolean }): Record<string, unknown> {
  assertBodyInput(input)
  const cc = input.cacheControl === true
  const last = input.view.turns.length - 1
  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: cc ? [{ type: 'text', text: input.view.system, cache_control: { ...EPHEMERAL } }] : input.view.system },
  ]
  input.view.turns.forEach((turn, i) => {
    messages.push({ role: 'user', content: cc && i === last ? [{ type: 'text', text: turn.user, cache_control: { ...EPHEMERAL } }] : turn.user })
    if (i < last) messages.push({ role: 'assistant', content: turn.answer })
  })
  if (input.thinking?.assistantPrefill) messages.push({ role: 'assistant', content: input.thinking.assistantPrefill })
  return {
    ...input.thinking?.overrides,
    model: input.service,
    messages,
    max_tokens: input.maxTokens,
    stream: false,
  }
}

/** One probe request: the buyer proxy path, the headers beside the mandatory ones, and the body. */
export interface BillingProbeRequest {
  variant: BillingProbeVariant
  path: VerifierProbePath
  headers: Readonly<Record<string, string>>
  body: Record<string, unknown>
}

/** The buyer proxy path each variant is posted to. */
const BILLING_PATHS: Readonly<Record<BillingProbeVariant, VerifierProbePath>> = Object.freeze({
  'messages+cc': '/v1/messages',
  'responses+key': '/v1/responses',
  'chat+cc': '/v1/chat/completions',
  chat: '/v1/chat/completions',
})

/** The buyer proxy path a variant is posted to: the one mapping for sending, reporting and the fingerprint. */
export function billingPathOf(variant: BillingProbeVariant): VerifierProbePath {
  return BILLING_PATHS[variant]
}

/** The request of a variant. `cacheKey` is required by `responses+key` and ignored by the others. */
export function buildBillingRequest(variant: BillingProbeVariant, input: BillingBodyInput & { cacheKey?: string }): BillingProbeRequest {
  switch (variant) {
    case 'messages+cc':
      return { variant, path: billingPathOf(variant), headers: { 'anthropic-version': ANTHROPIC_VERSION }, body: buildMessagesBody(input) }
    case 'responses+key': {
      if (input.cacheKey === undefined) throw new RangeError('responses+key needs a prompt cache key')
      return { variant, path: billingPathOf(variant), headers: {}, body: buildResponsesBody(input) }
    }
    case 'chat+cc':
    case 'chat':
      return { variant, path: billingPathOf(variant), headers: {}, body: buildChatBody({ ...input, cacheControl: variant === 'chat+cc' }) }
    default:
      throw new RangeError(`unknown billing probe variant ${String(variant)}`)
  }
}

/** The variant a refused (HTTP 400) variant falls back to once: `chat+cc` to plain `chat`; null for the others. */
export function billingFallbackVariant(variant: BillingProbeVariant): BillingProbeVariant | null {
  return variant === 'chat+cc' ? 'chat' : null
}

/** Whether a model name is Claude-class: its sellers cache on explicit breakpoints. */
export function isClaudeModel(model: string): boolean {
  return /(^|[^a-z])claude([^a-z]|$)/i.test(model)
}

/**
 * The native variant for a seller, from the APIs it advertises for the service: Messages with breakpoints when it
 * speaks Messages and the model is Claude-class or Messages is all it speaks; else Responses with a cache key when it
 * speaks Responses; else Chat, with breakpoints for a Claude-class model. A seller that advertises none of the three
 * is probed with plain Chat.
 */
export function chooseBillingVariant(input: { protocols?: readonly string[] | null; model: string }): BillingProbeVariant {
  const protocols = new Set(input.protocols ?? [])
  const claude = isClaudeModel(input.model)
  const native = ['anthropic-messages', 'openai-responses', 'openai-chat-completions'].filter((protocol) => protocols.has(protocol))
  if (protocols.has('anthropic-messages') && (claude || native.length === 1)) return 'messages+cc'
  if (protocols.has('openai-responses')) return 'responses+key'
  if (protocols.has('openai-chat-completions') && claude) return 'chat+cc'
  return 'chat'
}

function assertNonce(nonce: string): void {
  if (!/^[0-9a-f]{16}$/.test(nonce)) throw new RangeError('a billing nonce is 16 lowercase hex digits')
}

function assertShare(share: number): void {
  if (typeof share !== 'number' || !Number.isFinite(share) || share < 0 || share > 1) throw new RangeError(`share ${share} is not in [0, 1]`)
}

function assertSalt(salt: number): void {
  if (!Number.isSafeInteger(salt) || salt < 1 || salt > 9) throw new RangeError(`salt ${salt} is not a whole number from 1 to 9`)
}

function assertBodyInput(input: BillingBodyInput): void {
  if (typeof input.service !== 'string' || input.service.length === 0) throw new RangeError('a billing probe names its model')
  if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1) throw new RangeError('a billing probe reply limit is a positive whole number')
  if (input.view.turns.length === 0) throw new RangeError('a billing probe has at least one user turn')
}
