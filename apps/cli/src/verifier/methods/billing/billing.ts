import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { canonicalJsonStringify, thinkingLevelOf, thinkingStrategyRequest, type ThinkingDiscoveryStrategy } from '@antseed/fingerprints'
import { SPEND_ATTRIBUTION_HEADER } from '../../../proxy/spend-attribution.js'
import { coveredByFreeAllowance } from '../../../proxy/telemetry.js'
import { TELEMETRY_HEADERS } from '../../../proxy/telemetry-headers.js'
import type { AuditTaskLimiter } from '../../audit-concurrency.js'
import { costOfRequests, paidDispatchedRequests, requestCountOf, type AuditCostSummaryV1, type PaidRequest } from '../../proxy-evidence.js'
import type { ResponseAuthReader } from '../../response-auth-reader.js'
import { DEFAULT_SPEND_WAIT_TIMEOUT_MS, type RequestSpendReader } from '../../spend-reader.js'
import { isDiscoveryMember, isDiscoveryPrefill, settingLevel } from '../../audit-thinking.js'
import {
  addPeerOffer,
  isReplayWitnessService,
  replayWitnessAliases,
  replayWitnessPeers,
  screenSettingsKey,
  type ReplayAuditedModel,
} from '../shared/audited-model.js'
import { createCrowdDeadline, createCrowdVoteCache, resolveReplayWitnessVote, witnessVoteKey } from '../shared/crowd-votes.js'
import { signedFreeAllowance } from '../shared/signed-free-allowance.js'
import { isRecord, parseObject, type OutputRequestThinking } from '../shared/output-usage.js'
import { runOffClock, type SellerClock } from '../shared/seller-clock.js'
import {
  SIGNED_REQUEST_TRIES,
  assertRequestIdentities,
  sellerAskInput,
  sendSignedRequest,
  signedExchange,
  signedRecordRequestId,
  waitUnlessStopped,
  type SignedSellerRequestInput,
  type SignedSellerRequestV1,
  type VerifierProbePath,
} from '../shared/signed-seller-request.js'
import { REFERENCE_ROUTE_AMBIGUOUS, REFERENCE_TIME_LIMIT_MS, CROWD_TIME_LIMIT_MS } from '../tokens/tokenizer-precheck.js'
import {
  REFERENCE_MULTIPLE_PROVIDERS,
  createProviderLabelSanitizer,
  sanitizeFailedReference,
  sanitizeReferenceError,
  sanitizeReferenceFailure,
  sanitizeSellerRequest,
  sanitizeThrownCategory,
  type FailureDebugDetail,
  type ProviderLabelSanitizer,
} from '../shared/stored-failure.js'
import { peerComparisonKey, untilAbortedOr } from '../../utils.js'
import {
  BILLING_RULE,
  IMPOSSIBLE_CACHE_CODES,
  billingJudgeFingerprint,
  billingRuleById,
  cacheJudged,
  paidFor,
  judgeBillingCanary,
  outputSuspects,
  skippedOutputSuspect,
  withinLine,
  type BillingCallPrices,
  type BillingCanaryCall,
  type BillingCanaryInput,
  type BillingEditScope,
  type BillingFindingCode,
  type BillingJudgement,
  type BillingOutcome,
  type BillingRule,
  type CacheFindingCode,
  type CacheVerdict,
  type FixedPrefixExoneration,
} from './billing-judge.js'
import {
  NONCE_PREFIX_MAX_CHARS,
  WORKSPACE_SHAPE_COUNT,
  billingFallbackVariant,
  billingNonce,
  billingPathOf,
  buildBillingRequest,
  chooseBillingVariant,
  editLaterMessage,
  editView,
  isBillingPromptText,
  isClaudeModel,
  longUserTurn,
  piecesOf,
  systemPrompt,
  unchangedPrefixPieces,
  userTurn,
  workspaceShapeOf,
  BILLING_PROBE_VARIANTS,
  type BillingPromptView,
  type BillingProbeVariant,
  type BillingTurn,
} from './billing-prompts.js'
import { readBillingExchange, strictJsonMembers, type SignedBillingExchange, type SignedBillingReadingV1 } from './billing-usage.js'

/**
 * The billing check (`billing-v1`): an agent-style canary sent to one seller in the API it speaks natively, judged by
 * the pure judge (`billing-judge.ts`) from the usage the seller signed.
 *
 * Every audit sends two growing conversations (standard tool results, then long ones) of `turnsPerSession` calls and
 * one prefix-edit session of seven calls: a cold call, two warm turns, an edit inside a later message, an edit inside
 * the system prompt, a prompt changed from its first character, and a return to the unchanged branch. Every session
 * starts with a fresh nonce at character 0, so no earlier request shares a prefix with its first call.
 *
 * The texts of every session are one skeleton per model and run (`billingSkeleton`), the same for every seller but the
 * nonce, and the conversation keeps the answer each question asks for, not the seller's: a cache holds the prompt, never
 * the answer, so a seller's caching is judged the same, and every seller's prompts are the skeleton's. The reference is
 * asked once per model and run for the skeleton (`measureBillingReference`): the whole first call, the system prompts the
 * edits change, and each later turn on a short fixed base, from which every call's count follows exactly as message
 * templates add up (`billingReferencePrompts`).
 *
 * The seller is asked in its own API (`chooseBillingVariant`): Messages with breakpoints, Responses with a cache key,
 * or Chat (with breakpoints for a Claude-class model, falling back to plain Chat once when the seller refuses them with
 * HTTP 400). A Chat seller that refuses its thinking setting with HTTP 400 on the first call is asked without one from
 * then on, its reasoning unsuppressed. The signed request body is read back and must be the call's, member for member.
 *
 * A record follows from what it stores (`validateBilling`): every usage from the signed answers, every prompt from the
 * signed requests against the skeleton, every reference count from the stored asks, every crowd vote from its own
 * signed answers, and the judgement from the judge. Taken as stored, as the auditor's own observations: the reference's
 * counts (its endpoint's measurement), the seller's advertised prices, its thinking setting on Chat as the audit's
 * discovery found it (held to the settings discovery sends), and the buyer-signed payment steps (`paidMicroUsd`), which
 * are reported only and decide nothing.
 */

// ── the canary's prompts ─────────────────────────────────────────────────────────────────────────────────────────────

/** A model's canary texts for one run: one system prompt and the turns, written from `seed`. */
export interface BillingSkeleton {
  seed: string
  system: string
  standard: readonly BillingTurn[]
  long: readonly BillingTurn[]
}

export type BillingSessionId = 'g1' | 'g2' | 'x1'

/** The sessions of an audit, in the order they are sent. */
export const BILLING_SESSIONS: ReadonlyArray<{ id: BillingSessionId; kind: 'growing' | 'edit' }> = Object.freeze([
  { id: 'g1', kind: 'growing' },
  { id: 'g2', kind: 'growing' },
  { id: 'x1', kind: 'edit' },
])

/** One planned call of a session: its place, what it is, and the conversation it sends. */
export interface BillingPlannedCall {
  call: number
  kind: 'cold' | 'warm' | 'edit'
  edit?: { of: number; kept: number; scope: BillingEditScope }
  view: BillingPromptView
}

/** The texts of a model's canary for one run. */
export function billingSkeleton(seed: string, rule: BillingRule = BILLING_RULE): BillingSkeleton {
  const turns = Math.max(rule.turnsPerSession, 4)
  return {
    seed,
    system: systemPrompt(seed),
    standard: Array.from({ length: rule.turnsPerSession }, (_, index) => userTurn(seed, index + 1)),
    long: Array.from({ length: turns }, (_, index) => longUserTurn(seed, index + 1)),
  }
}

/**
 * The skeleton's system prompt with a session's nonce in place of the skeleton's own. The nonce leads line 1 behind a
 * short prefix of at most `NONCE_PREFIX_MAX_CHARS` characters, so the whole nonce stays near character 0 of every
 * session.
 */
export function sessionSystem(skeleton: BillingSkeleton, nonce: string): string {
  const firstLine = skeleton.system.split('\n', 1)[0]!
  const at = firstLine.indexOf(skeleton.seed)
  if (at < 0 || at > NONCE_PREFIX_MAX_CHARS) throw new Error('billing skeleton does not lead with its nonce')
  if (!/^[0-9a-f]{16}$/.test(nonce)) throw new RangeError('a billing nonce is 16 lowercase hex digits')
  return skeleton.system.slice(0, at) + nonce + skeleton.system.slice(at + skeleton.seed.length)
}

const conversation = (system: string, turns: readonly BillingTurn[], count: number): BillingPromptView => ({
  system,
  // The conversation keeps the answer each question asks for: a cache holds prompts, not answers.
  turns: turns.slice(0, count).map((turn) => ({ user: turn.text, answer: turn.expect })),
})

/**
 * The calls of one session for a nonce, in order. A growing session continues one conversation for `turnsPerSession`
 * calls (`g1` standard turns, `g2` long ones). The edit session (`x1`, long turns): a cold call, two warm turns; call 4
 * is call 3 with the second user turn cut in half and everything after it changed (a later-message edit, the first
 * message untouched); call 5 is call 2 changed from 75% of its system prompt on; call 6 is call 2 changed from its first
 * character; call 7 continues call 3 unchanged (a branch return).
 */
export function billingSessionCalls(skeleton: BillingSkeleton, id: BillingSessionId, nonce: string, rule: BillingRule = BILLING_RULE): BillingPlannedCall[] {
  const system = sessionSystem(skeleton, nonce)
  if (id !== 'x1') {
    const turns = id === 'g1' ? skeleton.standard : skeleton.long
    return Array.from({ length: rule.turnsPerSession }, (_, index) => ({
      call: index + 1,
      kind: index === 0 ? 'cold' : 'warm',
      view: conversation(system, turns, index + 1),
    }))
  }
  const view = (count: number) => conversation(system, skeleton.long, count)
  const two = view(2)
  const total = piecesOf(two).reduce((sum, piece) => sum + piece.length, 0)
  const later = editLaterMessage(view(3), 3, 0.5, 3)
  // The cut lands at 75% of the system prompt, at the next line start: inside the system prompt.
  const system75 = editView(two, (0.75 * system.length) / total, 1)
  const full = editView(two, 0, 2)
  const calls: BillingPlannedCall[] = [
    { call: 1, kind: 'cold', view: view(1) },
    { call: 2, kind: 'warm', view: two },
    { call: 3, kind: 'warm', view: view(3) },
    { call: 4, kind: 'edit', edit: { of: 3, kept: later.kept, scope: 'later-message' }, view: later.view },
    { call: 5, kind: 'edit', edit: { of: 2, kept: system75.kept, scope: 'system' }, view: system75.view },
    { call: 6, kind: 'edit', edit: { of: 2, kept: full.kept, scope: 'full' }, view: full.view },
    { call: 7, kind: 'edit', edit: { of: 3, kept: 1, scope: 'branch' }, view: view(4) },
  ]
  return calls.slice(0, rule.editSessionCalls)
}

// ── the reference ────────────────────────────────────────────────────────────────────────────────────────────────

/** The short fixed conversation every later turn is counted on. */
const BASE_SYSTEM = 'You are a terse assistant.'
const BASE_USER = 'Reply with OK.'
/** What a delivered answer is counted after, for the output check. */
const ANSWER_LEAD = 'Repeat this reply exactly:'
/**
 * Reply limit of every reference ask: the answer is not read, but a reasoning model cut off inside its reasoning may
 * report no usage at all, as for the pre-check and the input overhead check.
 */
const REFERENCE_MAX_TOKENS = 64
/** Times a reference ask is sent in all before an ask that reports no input tokens counts as failed. */
const REFERENCE_ASK_TRIES = 3
/** The wait before an ask that reported no input tokens is sent again. */
const REFERENCE_RETRY_DELAY_MS = 250
/** Reply limit of every seller call: an answer is one number. */
export const BILLING_MAX_TOKENS = 64

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

/** The pieces of a view as chat messages: the system prompt, then user and assistant turns in turn. */
const messagesOf = (pieces: readonly string[]): ChatMessage[] =>
  pieces.map((content, index) => ({ role: index === 0 ? 'system' : index % 2 === 1 ? 'user' : 'assistant', content }))

const askKey = (messages: readonly ChatMessage[]): string =>
  `m${createHash('sha256').update(canonicalJsonStringify(messages)).digest('hex').slice(0, 16)}`

/** One reference ask of the plan: a conversation whose input count is read. */
export interface BillingReferenceAskPlan {
  key: string
  messages: ChatMessage[]
}

/** How a call's reference count follows from the asks: a head conversation and the later turns on the base. */
interface PromptFormula {
  /** Keys whose counts are added, and keys whose counts are taken off. */
  plus: string[]
  minus: string[]
}

/** The reference asks of a skeleton and how each planned call's count follows from them (`billingReferencePlan`). */
export interface BillingReferencePlan {
  asks: BillingReferenceAskPlan[]
  formulas: Map<string, PromptFormula>
  /**
   * How the reference's count of each partial edit's unchanged prefix (an edit call with `kept` below 1, by
   * `<session>#<call>`) follows from the asks: the pieces it shares with the earlier call it edits
   * (`unchangedPrefixPieces`), counted as a conversation of their own. Never below the prefix's tokens: a piece cut
   * inside counts as a whole message, and a prefix of the system prompt alone is counted behind the short base user turn.
   * An edit from the first character keeps nothing and counts 0.
   */
  keptFormulas: Map<string, PromptFormula>
  first: string
  answerBase: string
  /**
   * The asks whose prompt no earlier ask of the plan can have cached any of: the first call's (the skeleton's system
   * prompt behind the run's nonce) and the full-edit call's (changed from its first character). A cache read on one of
   * them is a prompt of the reference's own host. Every other ask shares a prefix with an earlier one (the short base, or
   * most of the skeleton's system prompt), so what it reads may be the plan's own.
   */
  freshPrefixKeys: ReadonlySet<string>
}

/**
 * Every reference ask the skeleton needs and how each planned call's count follows from them. Chat templates wrap
 * every message on its own, so a conversation's count is the count of its first two messages plus, for each later
 * pair (an answer and a user turn), what that pair adds to the short base (`[base system, base user, answer, turn]`
 * minus `[base system, base user]`). The first two messages are asked whole where the system prompt is the skeleton's
 * with another first user turn (the first user turn swapped on the base), and whole for a changed system prompt.
 */
export function billingReferencePlan(skeleton: BillingSkeleton, rule: BillingRule = BILLING_RULE): BillingReferencePlan {
  const asks = new Map<string, ChatMessage[]>()
  const need = (messages: ChatMessage[]): string => {
    const key = askKey(messages)
    if (!asks.has(key)) asks.set(key, messages)
    return key
  }
  const base = need(messagesOf([BASE_SYSTEM, BASE_USER]))
  const answerBase = need(messagesOf([BASE_SYSTEM, ANSWER_LEAD]))
  const firstUser = skeleton.standard[0]!.text
  const first = need(messagesOf([skeleton.system, firstUser]))
  const fresh = new Set<string>([first])
  const formulas = new Map<string, PromptFormula>()
  const keptFormulas = new Map<string, PromptFormula>()
  // A conversation of at least two pieces: its first two messages, then each following pair (and a lone trailing answer,
  // behind the base user turn) on the short base.
  const conversationFormula = (pieces: readonly string[]): { plus: string[]; minus: string[]; head: string | null } => {
    const plus: string[] = []
    const minus: string[] = []
    let head: string | null = null
    if (pieces[0] === skeleton.system) {
      plus.push(first)
      if (pieces[1] !== firstUser) {
        plus.push(need(messagesOf([BASE_SYSTEM, pieces[1]!])))
        minus.push(need(messagesOf([BASE_SYSTEM, firstUser])))
      }
    } else {
      head = need(messagesOf([pieces[0]!, pieces[1]!]))
      plus.push(head)
    }
    let index = 2
    for (; index + 1 < pieces.length; index += 2) {
      plus.push(need(messagesOf([BASE_SYSTEM, BASE_USER, pieces[index]!, pieces[index + 1]!])))
      minus.push(base)
    }
    if (index < pieces.length) {
      plus.push(need(messagesOf([BASE_SYSTEM, BASE_USER, pieces[index]!, BASE_USER])))
      minus.push(base)
    }
    return { plus, minus, head }
  }
  for (const session of BILLING_SESSIONS) {
    const byCall = new Map<number, BillingPlannedCall>()
    for (const planned of billingSessionCalls(skeleton, session.id, skeleton.seed, rule)) {
      byCall.set(planned.call, planned)
      const { plus, minus, head } = conversationFormula(piecesOf(planned.view))
      // Changed from its first character: no earlier ask shares any of its prefix.
      if (head !== null && planned.edit?.scope === 'full') fresh.add(head)
      formulas.set(`${session.id}#${planned.call}`, { plus, minus })
      if (planned.kind === 'edit' && planned.edit && planned.edit.kept < 1) {
        const earlier = byCall.get(planned.edit.of)
        if (!earlier) throw new Error(`billing plan: call ${planned.call} of ${session.id} edits a call it does not have`)
        const shared = unchangedPrefixPieces(earlier.view, planned.view)
        let formula: PromptFormula
        if (shared.length === 0) formula = { plus: [], minus: [] }
        else if (shared.length === 1) formula = { plus: [need(messagesOf([shared[0]!, BASE_USER]))], minus: [] }
        else {
          const { plus: keptPlus, minus: keptMinus } = conversationFormula(shared)
          formula = { plus: keptPlus, minus: keptMinus }
        }
        keptFormulas.set(`${session.id}#${planned.call}`, formula)
      }
    }
  }
  return { asks: [...asks].map(([key, messages]) => ({ key, messages })), formulas, keptFormulas, first, answerBase, freshPrefixKeys: fresh }
}

/** One reference ask as stored: its key in the plan and the input it counted. */
export interface BillingReferenceAskV1 {
  key: string
  inputTokens: number | null
  /** Cached input the reference reported on the ask; null when it reported none. */
  cachedRead: number | null
  provider: string | null
  /** The ask was sent again after a try that counted no input: its read may be what that try cached. */
  retried?: true
}

/** The reference of one model and run: the skeleton's seed and every ask of its plan. */
export interface BillingReferenceV1 {
  /** The skeleton's seed (`billingSkeleton`): the texts every seller of the model is asked this run. */
  seed: string
  asks: BillingReferenceAskV1[]
  /** The route may serve several providers and none of the answers names one: the counts are no one host's. */
  ambiguous?: true
  /** The reference's count of the first call's prompt (what the model's sellers' first calls are held against). */
  count: number | null
  /** Cached input the reference itself reports on that first call: a host preamble every request starts with. */
  firstCallCached: number
  failure: string | null
}

/** What a reference ask returns for each body, in order. */
export type BillingReferenceAsk = (bodies: readonly Record<string, unknown>[], signal?: AbortSignal) => Promise<{
  upstream: unknown
  oneProvider?: boolean
  results: ReadonlyArray<{
    inputTokens: number | null
    cachedRead?: number | null
    provider?: string | null
    failure: string | null
    /** The reference client sent this body more than once (its own retry), so an earlier try may have warmed the cache. */
    retried?: boolean
  }>
}>

const referenceBody = (messages: readonly ChatMessage[]): Record<string, unknown> => ({ messages, max_tokens: REFERENCE_MAX_TOKENS, stream: false })

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** Whether an answer of the reference counts input: a whole number of tokens above 0. */
const countsInput = (result: { inputTokens: number | null }): boolean => isCount(result.inputTokens) && result.inputTokens > 0

type ReferenceAnswers = Awaited<ReturnType<BillingReferenceAsk>>

/** The reference's answers, and which of them were asked again (`askReferenceWithRetries`). */
type RetriedReferenceAnswers = ReferenceAnswers & { retried: boolean[] }

/**
 * Asks the reference every body, then each body whose answer counts no input again, alone, up to `REFERENCE_ASK_TRIES`
 * tries in all: a reasoning model's route now and then reports 0 input tokens. Each retried answer takes the place of
 * the one before it, whether it counts or not. The answers name one provider only while every try does. A try that ends with `signal`, does
 * not answer every body or rejects leaves the answers of the tries before it; null when the first try ends with
 * `signal`. Rejects only when the first try does. `retried` says which answers come from a try after the first, or
 * from a try the ask itself repeated.
 */
async function askReferenceWithRetries(
  ask: BillingReferenceAsk,
  bodies: readonly Record<string, unknown>[],
  options: { signal: AbortSignal; retryDelayMs: number },
): Promise<RetriedReferenceAnswers | null> {
  const { signal } = options
  const first = await untilAbortedOr(ask(bodies, signal), signal, null)
  if (!first) return null
  const retried = bodies.map((_, index) => first.results[index]?.retried === true)
  if (first.results.length !== bodies.length) return { ...first, retried }
  const results = [...first.results]
  let upstream = first.upstream
  let oneProvider = first.oneProvider
  for (let attempt = 2; attempt <= REFERENCE_ASK_TRIES; attempt += 1) {
    const failed = results.flatMap((result, index) => (countsInput(result) ? [] : [index]))
    if (failed.length === 0 || signal.aborted) break
    await waitUnlessStopped(options.retryDelayMs, signal)
    if (signal.aborted) break
    let again: ReferenceAnswers | null
    try {
      again = await untilAbortedOr(ask(failed.map((index) => bodies[index]!), signal), signal, null)
    } catch {
      continue
    }
    if (!again || again.results.length !== failed.length) break
    for (const [position, index] of failed.entries()) {
      results[index] = again.results[position]!
      retried[index] = true
    }
    upstream ??= again.upstream
    if (again.oneProvider === false) oneProvider = false
  }
  return { upstream, ...(oneProvider !== undefined ? { oneProvider } : {}), results, retried }
}

/**
 * The counts of a stored reference, or why there are none: the asks are the plan's, in its order, every count is a
 * positive whole number, and every answer names one provider.
 */
export function billingReferenceCounts(reference: Pick<BillingReferenceV1, 'seed' | 'asks' | 'ambiguous'>, rule: BillingRule = BILLING_RULE): {
  counts: Map<string, number> | null
  failure: string | null
} {
  return readReferenceCounts(reference, billingReferencePlan(billingSkeleton(reference.seed, rule), rule))
}

/** The counts of a stored reference against its plan (`billingReferenceCounts`). */
function readReferenceCounts(reference: Pick<BillingReferenceV1, 'asks' | 'ambiguous'>, plan: BillingReferencePlan): {
  counts: Map<string, number> | null
  failure: string | null
} {
  if (reference.asks.length !== plan.asks.length || reference.asks.some((ask, index) => ask.key !== plan.asks[index]!.key)) {
    return { counts: null, failure: 'the reference was not asked the skeleton\'s plan' }
  }
  if (reference.asks.some((ask) => ask.retried !== undefined && ask.retried !== true)) return { counts: null, failure: 'the reference stores an ask whose retry is not one' }
  if (reference.ambiguous === true) return { counts: null, failure: REFERENCE_ROUTE_AMBIGUOUS }
  if (reference.asks.some((ask) => !isCount(ask.inputTokens) || ask.inputTokens <= 0)) return { counts: null, failure: 'the reference reported no input tokens on an ask' }
  const providers = [...new Set(reference.asks.map((ask) => ask.provider))]
  if (providers.length !== 1) return { counts: null, failure: REFERENCE_MULTIPLE_PROVIDERS }
  return { counts: new Map(reference.asks.map((ask) => [ask.key, ask.inputTokens!])), failure: null }
}

/** A call's count from the asks' counts: its formula's counts added and taken off. */
const evaluateFormula = (formula: PromptFormula, counts: ReadonlyMap<string, number>): number =>
  formula.plus.reduce((sum, key) => sum + counts.get(key)!, 0) - formula.minus.reduce((sum, key) => sum + counts.get(key)!, 0)

/** Each planned call's count above 0 from the asks' counts, by `<session>#<call>`. */
function evaluatePromptFormulas(formulas: ReadonlyMap<string, PromptFormula>, counts: ReadonlyMap<string, number>): Map<string, number> {
  const prompts = new Map<string, number>()
  for (const [id, formula] of formulas) {
    const value = evaluateFormula(formula, counts)
    if (value > 0) prompts.set(id, value)
  }
  return prompts
}

/**
 * Each partial edit's count of its unchanged prefix, by `<session>#<call>`: 0 for an edit from the first character, and
 * any other only when it is not below 0.
 */
function evaluateKeptFormulas(formulas: ReadonlyMap<string, PromptFormula>, counts: ReadonlyMap<string, number>): Map<string, number> {
  const kept = new Map<string, number>()
  for (const [id, formula] of formulas) {
    if (formula.plus.length === 0 && formula.minus.length === 0) { kept.set(id, 0); continue }
    const value = evaluateFormula(formula, counts)
    if (value >= 0) kept.set(id, value)
  }
  return kept
}

/** Each partial edit's reference count of its unchanged prefix (`BillingReferencePlan.keptFormulas`); empty without counts. */
export function billingReferenceKept(reference: BillingReferenceV1, rule: BillingRule = BILLING_RULE): Map<string, number> {
  return referenceMapsFromPlan(reference, billingReferencePlan(billingSkeleton(reference.seed, rule), rule)).keptPrompts
}

/** Each planned call's reference count, by `<session>#<call>`; empty without counts. */
export function billingReferencePrompts(reference: BillingReferenceV1, rule: BillingRule = BILLING_RULE): Map<string, number> {
  return referenceMapsFromPlan(reference, billingReferencePlan(billingSkeleton(reference.seed, rule), rule)).prompts
}

/**
 * Against a plan already built, from one read of the reference's counts: each planned call's count (`prompts`, above 0)
 * and each partial edit's count of its unchanged prefix (`keptPrompts`, not below 0). Both empty without counts.
 */
function referenceMapsFromPlan(
  reference: Pick<BillingReferenceV1, 'asks' | 'ambiguous'>,
  plan: BillingReferencePlan,
): { prompts: Map<string, number>; keptPrompts: Map<string, number> } {
  const { counts } = readReferenceCounts(reference, plan)
  if (!counts) return { prompts: new Map(), keptPrompts: new Map() }
  return { prompts: evaluatePromptFormulas(plan.formulas, counts), keptPrompts: evaluateKeptFormulas(plan.keptFormulas, counts) }
}

function sanitizeBillingReference(
  reference: BillingReferenceV1,
  sanitizeProvider: ProviderLabelSanitizer,
): BillingReferenceV1 {
  const asks = reference.asks.map((ask) => {
    if (ask.provider === null || sanitizeProvider.isEmitted(ask.provider)) return ask
    const safe = sanitizeProvider(ask.provider)
    return safe === ask.provider ? ask : { ...ask, provider: safe }
  })
  const hasUpstream = Object.hasOwn(reference, 'upstream')
  const changed = hasUpstream || asks.some((ask, index) => ask !== reference.asks[index])
  if (!changed) return reference
  const { upstream: _upstream, ...rest } = reference as BillingReferenceV1 & { upstream?: unknown }
  return { ...rest, asks }
}

/**
 * Writes the skeleton of one model and run and asks the reference its plan once, each ask that counts no input again
 * (`askReferenceWithRetries`). Never rejects: a reference that cannot be asked, does not answer within `timeLimitMs`,
 * or still counts no input on an ask, has no count, and every seller of the model is undecided.
 */
export async function measureBillingReference(input: {
  ask: BillingReferenceAsk
  rule?: BillingRule
  seed?: string
  timeLimitMs?: number
  /** The wait before an ask that counted no input is sent again. */
  retryDelayMs?: number
  /** Shared per-measurement provider label sanitizer so `measureAnswers` preserves provider equality with this reference. */
  sanitizeProvider?: ProviderLabelSanitizer
  /** Receives local route provenance for run-side diagnostics only; never stored in evidence. */
  onUpstream?: (upstream: unknown) => void
  /** Receives safe failure categories / HTTP statuses for default warnings. */
  onFailure?: (summary: string) => void
  /** Receives structured failure diagnostics for debug logging only; never stored in evidence. */
  onDebugFailure?: (detail: FailureDebugDetail) => void
}): Promise<BillingReferenceV1> {
  const rule = input.rule ?? BILLING_RULE
  const seed = input.seed ?? billingNonce(randomUUID())
  const plan = billingReferencePlan(billingSkeleton(seed, rule), rule)
  const timeLimitMs = input.timeLimitMs ?? REFERENCE_TIME_LIMIT_MS
  const limit = AbortSignal.timeout(timeLimitMs)
  const finish = (reference: BillingReferenceV1, upstream: unknown): BillingReferenceV1 => {
    input.onUpstream?.(upstream)
    return reference
  }
  const empty = (failure: string, upstream: unknown = null): BillingReferenceV1 => (
    finish({ seed, asks: [], count: null, firstCallCached: 0, failure: failure.slice(0, 300) }, upstream)
  )
  try {
    // Isolate cold/fresh-prefix asks (`first`, full edit) in a first sequential batch that finishes (including retries)
    // before dispatching any ask sharing their nonce-led system prompt (system edit, unchanged prefix), so concurrent
    // asks in the same batch cannot warm the reference's cache and inflate `firstCallCached`.
    const freshIndices: number[] = []
    const restIndices: number[] = []
    for (const [index, ask] of plan.asks.entries()) {
      ;(plan.freshPrefixKeys.has(ask.key) ? freshIndices : restIndices).push(index)
    }
    const results: ReferenceAnswers['results'][number][] = new Array(plan.asks.length)
    const retried: boolean[] = new Array(plan.asks.length).fill(false)
    let upstream: unknown = null
    let oneProvider: boolean | undefined
    const retryDelayMs = input.retryDelayMs ?? REFERENCE_RETRY_DELAY_MS
    const runBatch = async (indices: readonly number[]): Promise<BillingReferenceV1 | null> => {
      if (indices.length === 0) return null
      const asked = await askReferenceWithRetries(input.ask, indices.map((index) => referenceBody(plan.asks[index]!.messages)), {
        signal: limit,
        retryDelayMs,
      })
      if (!asked) return empty(`the reference did not answer within ${timeLimitMs}ms`, upstream)
      if (asked.results.length !== indices.length) return empty('the reference did not answer every ask', upstream ?? asked.upstream)
      upstream ??= asked.upstream
      if (asked.oneProvider === false) oneProvider = false
      else if (oneProvider === undefined && asked.oneProvider !== undefined) oneProvider = asked.oneProvider
      for (const [position, index] of indices.entries()) {
        results[index] = asked.results[position]!
        retried[index] = asked.retried[position] === true
      }
      return null
    }
    const sanitizeProvider = input.sanitizeProvider ?? createProviderLabelSanitizer()
    const toStoredAsk = (index: number): BillingReferenceAskV1 => {
      const result = results[index]!
      return {
        key: plan.asks[index]!.key,
        inputTokens: isCount(result.inputTokens) ? result.inputTokens : null,
        cachedRead: isCount(result.cachedRead) ? result.cachedRead : null,
        provider: sanitizeProvider(result.provider),
        ...(retried[index] ? { retried: true as const } : {}),
      }
    }
    const freshAbort = await runBatch(freshIndices)
    if (freshAbort) return freshAbort
    const freshAsksByIndex = new Map(freshIndices.map((index) => [index, toStoredAsk(index)] as const))
    const freshAsks = freshIndices.map((index) => freshAsksByIndex.get(index)!)
    const freshProviders = new Set(freshAsks.map((ask) => ask.provider).filter((provider): provider is string => provider !== null))
    if (freshProviders.size > 1) {
      return finish({ seed, asks: freshAsks, count: null, firstCallCached: 0, failure: REFERENCE_MULTIPLE_PROVIDERS }, upstream)
    }
    if (oneProvider === false && freshAsks.every((ask) => ask.provider === null)) {
      return finish({ seed, asks: [], ambiguous: true as const, count: null, firstCallCached: 0, failure: REFERENCE_ROUTE_AMBIGUOUS }, upstream)
    }
    const freshFailed = freshIndices.some((index) => !countsInput(results[index]!))
    if (freshFailed) {
      const rawFreshFailure = freshIndices.map((index) => results[index]!.failure).find((failure) => failure) ?? null
      const safeFreshFailure = rawFreshFailure !== null
        ? sanitizeReferenceFailure(rawFreshFailure, { onFailure: input.onFailure, onDebugFailure: input.onDebugFailure, label: 'reference' })
        : null
      return empty(safeFreshFailure ?? 'the reference reported no input tokens on an ask', upstream)
    }
    const restAbort = await runBatch(restIndices)
    if (restAbort) return restAbort
    const asks = plan.asks.map((_ask, index) => freshAsksByIndex.get(index) ?? toStoredAsk(index))
    const ambiguous = oneProvider === false && asks.every((ask) => ask.provider === null)
    const stored: BillingReferenceV1 = { seed, asks, ...(ambiguous ? { ambiguous: true as const } : {}), count: null, firstCallCached: 0, failure: null }
    const counted = withReferenceCount(stored, plan)
    if (counted.count !== null || ambiguous) return finish(counted, upstream)
    const rawAskFailure = results.find((result) => result.failure)?.failure ?? null
    const safeAskFailure = rawAskFailure !== null
      ? sanitizeReferenceFailure(rawAskFailure, { onFailure: input.onFailure, onDebugFailure: input.onDebugFailure, label: 'reference' })
      : null
    return finish({ ...counted, failure: safeAskFailure ?? counted.failure }, upstream)
  } catch (error) {
    return empty(sanitizeReferenceError(error, { onFailure: input.onFailure, onDebugFailure: input.onDebugFailure, label: 'reference' }))
  }
}

/**
 * The reference's count of the first call and its own first-call cache, from its asks. The cache is the most read by an
 * ask whose prompt no earlier ask can have cached (`freshPrefixKeys`) and that was asked once: what such an ask reads is
 * a prompt of the reference's own host, and one that happened to read it cold says nothing. A retried ask may read what
 * its own first try cached, and any other ask what an earlier ask of the plan cached, so neither raises it.
 */
function withReferenceCount(reference: BillingReferenceV1, plan: BillingReferencePlan): BillingReferenceV1 {
  const { counts, failure } = readReferenceCounts(reference, plan)
  const value = counts ? evaluateFormula(plan.formulas.get('g1#1')!, counts) : 0
  const count = counts && value > 0 ? value : null
  const hostReads = reference.asks.filter((ask) => plan.freshPrefixKeys.has(ask.key) && ask.retried !== true)
  return {
    ...reference,
    count,
    firstCallCached: counts ? Math.max(0, ...hostReads.map((ask) => (isCount(ask.cachedRead) ? ask.cachedRead : 0))) : 0,
    failure: count === null ? (failure ?? 'the reference gave no count').slice(0, 300) : null,
  }
}

// ── the record ───────────────────────────────────────────────────────────────────────────────────────────────────

/** One call of a session as stored: the signed request, what it is, and what was read from it. */
export interface BillingCallV1 extends SignedSellerRequestV1 {
  call: number
  kind: 'cold' | 'warm' | 'edit'
  edit?: { of: number; kept: number; scope: BillingEditScope }
  /** The variant the call was sent as. */
  variant: BillingProbeVariant
  /** Seconds since the previous call of the session came back; null on call 1. */
  gapS: number | null
  /** The reference's count of the call's prompt (`billingReferencePrompts`). */
  refPrompt: number | null
  /** The reference's count of the delivered answer, measured for an output suspect only. */
  refAnswer?: number | null
  /**
   * The reference's count of the unchanged prefix of a partial edit (`billingReferenceKept`): on edit calls with `kept`
   * below 1 only, null when the reference gave none.
   */
  refKept?: number | null
  /** The signed usage, read strictly (`readBillingExchange`) from the call's own signed request; null when the call has none. */
  usage: SignedBillingReadingV1 | null
  /** The prices the call was billed at: its last try's, else the seller's advertised ones. */
  prices: BillingCallPrices | null
  /** Micro-USDC the auditor's buyer signed for the call, as a decimal string; null when unknown. */
  paidMicroUsd: string | null
  /**
   * True when the call's verified signed response preimage carries `x-antseed-free-tier: covered`: the buyer owed
   * nothing for it, so monetary billing totals exclude it while cache and token-count diagnostics keep its usage.
   */
  freeAllowance?: true
}

export interface BillingSessionV1 {
  id: BillingSessionId
  kind: 'growing' | 'edit'
  /** The nonce at character 0 of the session's system prompt. */
  nonce: string
  /**
   * The secret the session's request IDs are derived with (`billingProbeRequestId`): 32 lowercase hex digits, stored
   * here and never sent to the seller.
   */
  requestIdSalt: string
  /** The variant the session's calls were sent as (the fallback after a refusal). */
  variant: BillingProbeVariant
  /** The probe's breakpoints were refused (HTTP 400) and the session was sent without them. */
  breakpointsDropped: boolean
  /** The first call as first sent, refused with HTTP 400 for its breakpoints. */
  refused?: SignedSellerRequestV1
  calls: BillingCallV1[]
}

/** The reference's count of a delivered answer, asked for an output suspect. */
export interface BillingAnswerAskV1 {
  /** `<session>#<call>`. */
  id: string
  text: string
  inputTokens: number | null
  provider: string | null
}

/** Another seller of the model whose signed first call is a vote in the crowd's tally. */
export interface BillingBackerV1 {
  peerId: string
  service: string
  nonce: string
  /** The secret its first call's request IDs are derived with (`billingProbeRequestId`), never sent to it. */
  requestIdSalt: string
  /** The thinking suppression its first call carried (its own audit's, or none when asked for the crowd). */
  thinking: OutputRequestThinking | null
  request: BillingCallV1
}

/** What the model's other sellers signed for the first call, when an accusation rests on the reference. */
export interface BillingCrowdV1 {
  /** Each other seller's signed first-call input, ascending; null where none could be read. */
  counts: Array<number | null>
  /** Every other seller counted within the line of the reference, with its signed request. */
  backers: BillingBackerV1[]
  /**
   * Every other seller counted off the line of the reference, with its signed request: its count can outvote the
   * backers, so it is held to its signed answer too.
   */
  others: BillingBackerV1[]
  /** The requests this check sent to the model's other sellers, each with its tries and what they cost. */
  requests: PaidRequest[]
}

/** A seller's billing check, as stored in its audit evidence. */
export interface BillingV1 {
  rule: BillingRule
  outcome: BillingOutcome
  /** Why the outcome is not clean; null when clean. */
  reason: string | null
  /** The service the seller was asked for, and the APIs it advertises for it. */
  service: string
  protocols: string[]
  /** The native variant chosen for the seller (`chooseBillingVariant`). */
  variant: BillingProbeVariant
  /** The seller's advertised prices, for a call whose try carries none. */
  pricing: BillingCallPrices | null
  /**
   * The thinking suppression the Chat calls carried (the seller's own, as for its questions); null after the seller
   * refused it (`thinkingRefused`).
   */
  thinking: OutputRequestThinking | null
  /**
   * The first call as first sent with the seller's thinking setting, refused with HTTP 400: every call was then sent
   * without one, and the seller's reasoning counts as unsuppressed.
   */
  thinkingRefused?: SignedSellerRequestV1
  /**
   * The seller's reasoning could not be suppressed, the calls carried no suppression (any variant but Chat), or their
   * setting leaves reasoning on (`thinkingLeavesReasoningOn`): output that itemises no reasoning is not judged. The judge
   * reads a setting that leaves reasoning on from `thinking` itself, whatever this says (`billingCanaryInput`).
   */
  reasoningUnsuppressed: boolean
  reference: BillingReferenceV1
  sessions: BillingSessionV1[]
  answers: BillingAnswerAskV1[]
  crowd?: BillingCrowdV1
  /** Set instead of `crowd` when the crowd was asked but ended without a tally: the requests already sent. */
  crowdRequests?: PaidRequest[]
  /** The judge's result (`judgeBillingCanary`); null when the seller was not asked. */
  judgement: BillingJudgement | null
}

/** Whether calls of a variant carry the seller's thinking suppression: a Chat setting, sent on Chat calls only. */
const carriesThinking = (variant: BillingProbeVariant): boolean => variant === 'chat' || variant === 'chat+cc'

/** The namespace the billing probes' request IDs are hashed under. */
const PROBE_ID_NAMESPACE = Buffer.from('6f1d4c2a8b3e4f5a9c7d0e1b2a3f4c5d', 'hex')

/** A fresh secret for a session's (or a crowd vote's) request IDs: 16 random bytes as 32 lowercase hex digits. */
export const newRequestIdSalt = (): string => randomBytes(16).toString('hex')

/** Whether a stored request ID secret has the shape `newRequestIdSalt` gives. */
const isRequestIdSalt = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)

/** What a billing probe's request ID is derived from: the try of one call, as the check sends it. */
export interface BillingProbeRequestIdInput {
  /** The secret of the session (or of the crowd vote), never sent to the seller. */
  salt: string
  /** The nonce of the session (or of the crowd vote) the call leads with. */
  nonce: string
  sessionId: BillingSessionId
  call: number
  variant: BillingProbeVariant
  /** Whether the call carries a thinking setting. */
  hasThinking: boolean
  /** 1-based try of the call (`SIGNED_REQUEST_TRIES` at most). */
  attempt: number
}

/**
 * The request ID of one try of a billing call: SHA-256 of the session's secret salt and the call's nonce, session,
 * position, variant, thinking setting and try, shaped as an RFC 4122 version 4 UUID. On the wire it looks like any
 * random request ID, and without the salt a seller cannot recompute it. The buyer proxy forwards it as the seller's
 * request ID and the seller signs it in its ResponseAuth, so a stored signed answer shows which try it is of: one signed
 * under any ID but the first try's is of a retry, whatever request IDs are stored beside it (`billingCanaryInput`). A
 * changed salt cannot turn a retry's signed ID into a first try's: that needs a second preimage on 122 bits.
 */
export function billingProbeRequestId(input: BillingProbeRequestIdInput): string {
  const name = `${input.nonce}/${input.sessionId}/${input.call}/${input.variant}/${input.hasThinking ? 't' : 'n'}/${input.attempt}`
  const bytes = createHash('sha256').update(PROBE_ID_NAMESPACE).update(input.salt, 'utf8').update('\0').update(name, 'utf8').digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** The request IDs of every try a call can be sent under (`billingProbeRequestId`), first try first. */
function billingAttemptIds(input: Omit<BillingProbeRequestIdInput, 'attempt'>): string[] {
  return Array.from({ length: SIGNED_REQUEST_TRIES }, (_, index) => billingProbeRequestId({ ...input, attempt: index + 1 }))
}

/**
 * Whether a stored Chat setting leaves the seller's reasoning on. A setting that sends members is decided by them alone:
 * on when they ask for a thinking level other than `none` and no prefill; members that are no level (`enable_thinking:
 * false`, `thinking: {type: 'disabled'}`) leave it off, whatever the strategy's name says. A setting that sends no
 * members is decided by its strategy: on for `bare` or `bare-expanded` (nothing suppressed thinking) or, without a
 * prefill, a level other than `none` (`low` or `minimal` on a model that always thinks). Off for overrides that are no
 * object, a setting that turns thinking off (`none`, `disable-thinking`, `enable-thinking-false`, `prefill`) and no
 * setting (`null`/`undefined`; `billingCanaryInput` and `runBilling` treat `thinking === null` as unsuppressed).
 * Reasoning left on and not itemised cannot be told apart from padded output, so that output is not judged.
 */
export function thinkingLeavesReasoningOn(thinking: OutputRequestThinking | null | undefined): boolean {
  if (!thinking) return false
  const sent: unknown = thinking.overrides
  if (sent !== undefined && !isRecord(sent)) return false
  const overrides = sent ?? {}
  if (Object.keys(overrides).length > 0) {
    if (thinking.assistantPrefill !== undefined) return false
    const level = settingLevel({ overrides })
    return level !== null && level !== 'none'
  }
  const strategy: unknown = (thinking as { strategy?: unknown }).strategy
  if (strategy === 'bare' || strategy === 'bare-expanded') return true
  if (thinking.assistantPrefill !== undefined) return false
  const level = thinkingLevelOf(strategy)
  return level !== null && level !== 'none'
}

/** The request of one call of a session: the variant's body for the call's conversation. */
export function billingCallRequest(input: {
  variant: BillingProbeVariant
  service: string
  view: BillingPromptView
  nonce: string
  /** The session's secret salt, never sent on the wire: required on Responses to derive an unguessable cache key. */
  requestIdSalt?: string
  thinking: OutputRequestThinking | null
}): ReturnType<typeof buildBillingRequest> {
  if (input.variant === 'responses+key' && !input.requestIdSalt) {
    throw new RangeError('a Responses billing call needs its session secret for its cache key')
  }
  // A thinking suppression is a Chat setting (discovered on Chat questions): it is sent on Chat calls only.
  return buildBillingRequest(input.variant, {
    service: input.service,
    view: input.view,
    maxTokens: BILLING_MAX_TOKENS,
    ...(carriesThinking(input.variant) && input.thinking ? { thinking: input.thinking } : {}),
    ...(input.variant === 'responses+key' ? { cacheKey: billingCacheKey(input.nonce, input.requestIdSalt!) } : {}),
  })
}

/**
 * The Responses `prompt_cache_key` of a session: 24 hex digits of SHA-256 over the session's secret salt (stored in the
 * evidence, never sent on the wire) and its nonce, so a seller cannot derive the key from the wire nonce to recognise
 * the check while anyone validating the record rebuilds the exact key.
 */
export function billingCacheKey(nonce: string, salt: string): string {
  return createHash('sha256').update(`billing-cache-key-${salt}:${nonce}`).digest('hex').slice(0, 24)
}

/**
 * The judge's input from a record: each call with its signed usage, counts and prices. Reasoning counts as unsuppressed
 * when the record says so, when no thinking setting was sent (`record.thinking === null`), or when its stored setting
 * leaves reasoning on (`thinkingLeavesReasoningOn`), so a stored record, a re-judged one and `validateBilling` all judge
 * unsuppressed reasoning the same way, whatever it stores.
 */
export function billingCanaryInput(record: Pick<BillingV1, 'sessions' | 'reference' | 'crowd' | 'reasoningUnsuppressed' | 'thinking'>): BillingCanaryInput {
  const count = record.reference.count
  return {
    sessions: record.sessions.map((session) => ({
      id: session.id,
      kind: session.kind,
      calls: session.calls.map((call): BillingCanaryCall => ({
        call: call.call,
        kind: call.kind,
        ...(call.edit ? { edit: { ...call.edit, ...(call.refKept !== undefined ? { refKept: call.refKept } : {}) } } : {}),
        gapS: call.gapS,
        refPrompt: call.refPrompt,
        ...(call.refAnswer !== undefined ? { refAnswer: call.refAnswer } : {}),
        usage: call.usage,
        prices: call.prices,
        paidMicroUsd: call.paidMicroUsd === null ? null : BigInt(call.paidMicroUsd),
        // Answered on a retry: a try before it may have been served and cached. Read from the request ID the seller
        // signed, never from the request IDs stored beside it: any ID but the first try's is a retry's.
        ...(signedRetry(record, session, call) ? { retried: true as const } : {}),
        ...(call.freeAllowance === true || (call.usage !== null && signedFreeAllowance(call)) ? { freeAllowance: true as const } : {}),
      })),
    })),
    refFirstCallCached: record.reference.firstCallCached,
    crowd: record.crowd && count !== null ? { reference: count, counts: record.crowd.counts } : null,
    reasoningUnsuppressed: record.reasoningUnsuppressed === true || record.thinking === null || thinkingLeavesReasoningOn(record.thinking),
    breakpointsDropped: record.sessions.some((session) => session.breakpointsDropped),
  }
}

/**
 * Whether a call's signed answer is of a retry: the seller signed another request ID than the call's first try's. A
 * session stored without its request ID secret cannot show a first try, so each of its answers counts as a retry's.
 */
function signedRetry(
  record: Pick<BillingV1, 'thinking'>,
  session: Pick<BillingSessionV1, 'id' | 'nonce' | 'requestIdSalt'>,
  call: Pick<BillingCallV1, 'call' | 'variant' | 'responseAuth'>,
): boolean {
  const signedId = signedRecordRequestId(call)
  if (signedId === null) return false
  if (typeof session.requestIdSalt !== 'string') return true
  const firstTry = billingProbeRequestId({
    salt: session.requestIdSalt, nonce: session.nonce, sessionId: session.id, call: call.call, variant: call.variant,
    hasThinking: carriesThinking(call.variant) && record.thinking !== null, attempt: 1,
  })
  return signedId !== firstTry
}

/** Whether a judgement rests on a reference only the crowd can back: the check then asks the model's other sellers. */
export function billingNeedsCrowd(judgement: Pick<BillingJudgement, 'findings' | 'fixedPrefix'>): boolean {
  const prefix = judgement.fixedPrefix
  // A prefix that fits every prompt stays allowed whatever the crowd says; so do reads
  // the same in every session within the full-edit read, or whose only full-edit observation a retry took away.
  const settled = prefix.fitsEveryPrompt === true
    || (prefix.stableAcrossSessions === true && (prefix.boundedByFullEdit === true || prefix.fullEditRetried === true))
  return judgement.findings.some((finding) => finding.code === 'REFERENCE_NOT_BACKED')
    || (prefix.status === 'unverified' && prefix.coveredByExtraInput === false && !settled)
}

/** A call's prices: those its last try was billed at, else the seller's advertised ones. */
export function billingCallPrices(call: Pick<SignedSellerRequestV1, 'attemptCosts'>, pricing: BillingCallPrices | null): BillingCallPrices | null {
  const cost = call.attemptCosts[call.attemptCosts.length - 1]
  if (cost && Number.isFinite(cost.inputUsdPerMillion) && Number.isFinite(cost.outputUsdPerMillion)) {
    return {
      inputUsdPerMillion: cost.inputUsdPerMillion,
      outputUsdPerMillion: cost.outputUsdPerMillion,
      ...(cost.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: cost.cachedInputUsdPerMillion } : {}),
    }
  }
  return pricing ? { ...pricing } : null
}

// ── running the check ────────────────────────────────────────────────────────────────────────────────────────────

/** A seller this check asks. */
export interface BillingSeller {
  peerId: string
  service: string
  serviceAliases?: readonly string[]
  /** The APIs the seller advertises for the service. */
  protocols?: readonly string[]
  /** The seller's advertised prices for the service. */
  pricing?: BillingCallPrices | null
  /**
   * The seller's provider whose offer speaks the probed API natively: every probe names it (`x-antseed-provider`), so
   * the buyer proxy never picks a cheaper offer it would have to translate to. Null when the seller has no such offer.
   */
  provider?: string | null
}

type SellerAskInput = Omit<SignedSellerRequestInput, 'onSend' | 'path' | 'extraHeaders'> & Pick<BillingSeller, 'provider'>

/**
 * How the check waits: between calls, drawn in `gapRangeS`, off the seller's clock and off the audit's total time;
 * and before the reference is asked again. Tests pass their own.
 */
export interface BillingTiming {
  /** The pause before the next call of a session, in milliseconds. */
  gapMs?: () => number
  /** Waits `ms`, ending early on `signal`. */
  pause?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
  now?: () => number
  /** The wait before an answer the reference counted no input for is asked again. */
  retryDelayMs?: number
  /** The longest wait for the buyer's spend rows once the verdict is in: report only, on its own time. */
  spendTimeoutMs?: number
}

/** A call's request record before its first try. */
const newCall = (planned: BillingPlannedCall, variant: BillingProbeVariant, gapS: number | null): BillingCallV1 => ({
  requestIds: [], statusCode: null, attemptCosts: [], responseAuth: null, failureReason: null,
  call: planned.call, kind: planned.kind, ...(planned.edit ? { edit: planned.edit } : {}), variant, gapS,
  refPrompt: null, usage: null, prices: null, paidMicroUsd: null,
})

/**
 * Sends one call to the seller's provider that speaks its API natively (`BillingSeller.provider`), so the buyer proxy
 * routes it there and never translates it.
 * Its usage is read from the verified signed answer, only once the signed request is the call's (`signedForCall`).
 * Never rejects.
 */
async function sendCall(
  input: SellerAskInput & {
    extraHeaders?: Readonly<Record<string, string>>
    onFailure?: (summary: string) => void
    onDebugFailure?: (detail: FailureDebugDetail) => void
    label?: string
  },
  record: BillingCallV1,
  request: ReturnType<typeof buildBillingRequest>,
  /** Called each time a try leaves the limiter for the seller. */
  onSend?: () => void,
): Promise<BillingCallV1> {
  const body = new TextEncoder().encode(JSON.stringify(request.body))
  const extraHeaders = { ...input.extraHeaders, ...(input.provider ? { 'x-antseed-provider': input.provider } : {}), ...request.headers }
  const baseWait = input.wait ?? waitUnlessStopped
  // Pause the parent audit clock during retry backoff waits so backoff delays never exhaust the seller's total time.
  const retryWait = (ms: number, signal?: AbortSignal): Promise<void> => runOffClock(input.clock, () => baseWait(ms, signal))
  const sent = await sendSignedRequest({ ...input, path: request.path, extraHeaders, wait: retryWait, ...(onSend ? { onSend } : {}) }, body, record, {
    reset: (call) => {
      call.usage = null
      delete call.freeAllowance
      freeAllowanceCalls.delete(call)
      unitPricedCalls.delete(call)
    },
    inspect: (call, responseHeaders) => {
      // What the buyer says of the answer's price, kept beside the record (never stored): whether a spend row can exist.
      if (coveredByFreeAllowance(responseHeaders)) freeAllowanceCalls.add(call)
      if (responseHeaders[TELEMETRY_HEADERS.unitPriced] === '1') unitPricedCalls.add(call)
      const exchange = signedExchange(call)
      if (!exchange || !signedForCall(exchange, call.responseAuth?.record?.advertisedService, request)) {
        return 'the request the seller signed is not the call\'s request'
      }
      call.usage = readBillingExchange(exchange)
      if (call.usage !== null && signedFreeAllowance(call)) {
        call.freeAllowance = true
        freeAllowanceCalls.add(call)
      }
      return call.usage === null ? 'the response the seller signed has no usage the billing check can read' : null
    },
  })
  return sanitizeSellerRequest(sent, {
    stopped: (input.clock?.signal ?? input.signal)?.aborted === true,
    onFailure: input.onFailure,
    onDebugFailure: input.onDebugFailure,
    label: input.label ?? `seller ${input.peerId}`,
  })
}

/** The session (or crowd vote) a planned call is sent under: its ID, nonce and request ID secret. */
interface BillingSessionIdentity {
  id: BillingSessionId
  nonce: string
  requestIdSalt: string
}

/**
 * Sends a planned call as `call.variant` under the session's nonce, each try under its own request ID derived from what
 * the call sends (`billingProbeRequestId`), the body written for `input.service`. Never rejects.
 */
function sendPlannedCall(
  input: SellerAskInput & {
    extraHeaders?: Readonly<Record<string, string>>
    onFailure?: (summary: string) => void
    onDebugFailure?: (detail: FailureDebugDetail) => void
    label?: string
  },
  session: BillingSessionIdentity,
  plannedCall: BillingPlannedCall,
  call: BillingCallV1,
  thinking: OutputRequestThinking | null,
  onSend?: () => void,
): Promise<BillingCallV1> {
  const { id: sessionId, nonce, requestIdSalt: salt } = session
  const hasThinking = carriesThinking(call.variant) && thinking !== null
  const requestIdForAttempt = (attempt: number): string => billingProbeRequestId({ salt, nonce, sessionId, call: plannedCall.call, variant: call.variant, hasThinking, attempt })
  const request = billingCallRequest({ variant: call.variant, service: input.service, view: plannedCall.view, nonce, requestIdSalt: salt, thinking })
  const label = `${input.label ?? `seller ${input.peerId}`} ${sessionId}#${plannedCall.call}`
  return sendCall({ ...input, requestIdForAttempt, label }, call, request, onSend)
}

/** Whether a request was refused with HTTP 400 and no signed answer: the seller turned its body down. */
const refused400 = (request: SignedSellerRequestV1): boolean => request.statusCode === 400 && signedExchange(request) === null

/**
 * Whether a stored refusal has the shape `sendSignedRequest` gives a refused call: 1 to `SIGNED_REQUEST_TRIES` request
 * IDs, its attempt costs, and HTTP 400 with no signed answer.
 */
function isStoredRefusal(value: unknown): value is SignedSellerRequestV1 {
  if (!isRecord(value)) return false
  const requestIds = value['requestIds']
  return Array.isArray(requestIds) && requestIds.length >= 1 && requestIds.length <= SIGNED_REQUEST_TRIES
    && requestIds.every((id) => typeof id === 'string' && id.length > 0)
    && Array.isArray(value['attemptCosts'])
    && refused400(value as unknown as SignedSellerRequestV1)
}

/** A refused call as stored: its request and what it cost, without what the check reads from an answer. */
const refusalOf = (call: BillingCallV1): SignedSellerRequestV1 => ({
  requestIds: call.requestIds, statusCode: call.statusCode, attemptCosts: call.attemptCosts, responseAuth: call.responseAuth, failureReason: call.failureReason,
})

/** The seller's first call as its vote: the call when it has a signed usage, under the session's nonce and setting. */
export interface BillingFirstCall {
  call: BillingCallV1 | null
  nonce: string
  requestIdSalt: string
  thinking: OutputRequestThinking | null
}

/** Why a check the audit stopped is undecided, when it flagged nothing: before its first call, or after it. */
export const STOPPED_BEFORE_BILLING = 'the audit was stopped before the billing check started'
export const STOPPED_DURING_BILLING = 'the audit was stopped while the billing check was running'

/**
 * One seller's check: the canary's sessions in order, then the reference's count of each output suspect's answer, then
 * the model's other sellers when an accusation rests on the reference. Never rejects.
 */
export async function runBilling(input: SellerAskInput & BillingTiming & {
  reference: (sanitizeProvider: ProviderLabelSanitizer) => Promise<BillingReferenceV1>
  /** Shared per-measurement provider label sanitizer used for both reference and answer asks. */
  sanitizeProvider?: ProviderLabelSanitizer
  rule?: BillingRule
  protocols?: readonly string[]
  pricing?: BillingCallPrices | null
  thinking?: OutputRequestThinking | null
  reasoningUnsuppressed?: boolean
  /** Asks the reference to count each body's input: for output suspects' answers. */
  askAnswers?: BillingReferenceAsk
  /** What the model's other sellers sign for the first call. */
  crowd?: (reference: BillingReferenceV1) => Promise<BillingCrowdV1>
  /**
   * Told as the seller's first call leaves, before it is answered: the promise settles once it and any fallback after a
   * refusal with HTTP 400 are done, with the answered call (null without a signed usage, or when the check ends first).
   * A crowd that needs the seller's vote meanwhile waits for it instead of asking the seller again.
   */
  onFirstCallStart?: (pending: Promise<BillingFirstCall>) => void
  spendReader?: RequestSpendReader | null
  /** The tag the buyer records the spend under (`verifierSpendTag`). */
  spendTag?: string
  /** Seeds the sessions' nonces; random by default. */
  nonce?: (session: BillingSessionId) => string
  /** Seeds the sessions' request ID secrets (`newRequestIdSalt`); random by default. */
  requestIdSalt?: (session: BillingSessionId) => string
  /** Receives safe failure categories / HTTP statuses for default warnings. */
  onFailure?: (summary: string) => void
  /** Receives structured failure diagnostics for debug logging only; never stored in evidence. */
  onDebugFailure?: (detail: FailureDebugDetail) => void
}): Promise<BillingV1> {
  const rule = input.rule ?? BILLING_RULE
  const stop = input.clock?.signal ?? input.signal
  const now = input.now ?? (() => performance.now())
  const pause = input.pause ?? waitUnlessStopped
  const gapMs = input.gapMs ?? (() => (rule.gapRangeS[0] * 1000) + randomInt(Math.max(1, (rule.gapRangeS[1] - rule.gapRangeS[0]) * 1000 + 1)))
  const protocols = [...new Set(input.protocols ?? [])].sort()
  const variant = chooseBillingVariant({ protocols, model: input.service })
  // A Chat setting: calls in another API carry none, so the record (and the crowd vote) names none.
  const thinking = carriesThinking(variant) ? (input.thinking ?? null) : null
  const pricing = input.pricing ?? null
  const sanitizeProvider = input.sanitizeProvider ?? createProviderLabelSanitizer()
  const reference = sanitizeFailedReference(
    sanitizeBillingReference(await input.reference(sanitizeProvider), sanitizeProvider),
    {
      onFailure: input.onFailure,
      onDebugFailure: input.onDebugFailure,
      label: 'reference',
    },
  )
  const record: BillingV1 = {
    rule, outcome: 'inconclusive', reason: null, service: input.service, protocols, variant, pricing, thinking,
    // Calls that carry no thinking setting (Messages, Responses, or bare Chat requests with no suppression) leave
    // the seller's reasoning as it is, as does a setting that leaves it on. A fallback is always from one Chat
    // variant to the other, so the chosen variant decides it.
    reasoningUnsuppressed: input.reasoningUnsuppressed === true || !carriesThinking(variant) || thinking === null || thinkingLeavesReasoningOn(thinking),
    reference, sessions: [], answers: [], judgement: null,
  }
  if (reference.count === null) {
    record.reason = `no reference to compare with: ${reference.failure ?? 'the reference gave no count'}`
    return record
  }
  const skeleton = billingSkeleton(reference.seed, rule)
  const plan = billingReferencePlan(skeleton, rule)
  const { prompts, keptPrompts } = referenceMapsFromPlan(reference, plan)
  const sellerInput: SellerAskInput & { extraHeaders?: Record<string, string> } = {
    ...input,
    ...(stop ? { signal: stop } : {}),
    ...(input.spendTag ? { extraHeaders: { [SPEND_ATTRIBUTION_HEADER]: input.spendTag } } : {}),
  }
  let sessionVariant = variant
  let dropped = false
  let activeThinking = thinking
  // The seller's first call as its vote, published as it leaves and always settled, also when the check ends first.
  let firstVote: { resolve: (first: BillingFirstCall) => void } | null = null
  try {
    for (const planned of BILLING_SESSIONS) {
      if (stop?.aborted) break
      const nonce = input.nonce?.(planned.id) ?? billingNonce(randomUUID())
      const requestIdSalt = input.requestIdSalt?.(planned.id) ?? newRequestIdSalt()
      const session: BillingSessionV1 = { id: planned.id, kind: planned.kind, nonce, requestIdSalt, variant: sessionVariant, breakpointsDropped: dropped, calls: [] }
      record.sessions.push(session)
      let lastEnded: number | null = null
      let failedInRow = 0
      for (const plannedCall of billingSessionCalls(skeleton, planned.id, nonce, rule)) {
        if (stop?.aborted) break
        // The pause is the check's own wait, so it is off the audit's total time too.
        if (lastEnded !== null) await runOffClock(input.clock, () => pause(gapMs(), stop))
        if (stop?.aborted) break
        // Measured as each try leaves for the seller: a wait for a slot of the limiter ages the cache too.
        const previousEnded = lastEnded
        const gapS = (): number | null => (previousEnded === null ? null : Math.max(0, Math.round((now() - previousEnded) / 100) / 10))
        const send = async (variant: BillingProbeVariant, thinking: OutputRequestThinking | null): Promise<BillingCallV1> => {
          let sentGapS = gapS()
          const call = newCall(plannedCall, variant, sentGapS)
          session.calls[plannedCall.call - 1] = call
          const answered = await sendPlannedCall(sellerInput, session, plannedCall, call, thinking, () => { sentGapS = gapS() })
          answered.gapS = sentGapS
          return answered
        }
        const first = planned.id === 'g1' && plannedCall.call === 1
        if (first && input.onFirstCallStart) {
          let resolve: (first: BillingFirstCall) => void = () => {}
          const pending = new Promise<BillingFirstCall>((settle) => { resolve = settle })
          firstVote = { resolve }
          input.onFirstCallStart(pending)
        }
        let call = await send(session.variant, activeThinking)
        // A seller that refuses the breakpoints with HTTP 400 is asked without them, once, and so on from then on. With a
        // thinking setting sent too, the breakpoints go first: an HTTP 400 does not say which member was refused, and
        // dropping the setting first would end output judging for a seller that refuses only the breakpoints, while
        // cache recognition is report only.
        const fallback = billingFallbackVariant(session.variant)
        if (plannedCall.call === 1 && fallback && refused400(call) && !stop?.aborted) {
          session.refused = refusalOf(call)
          session.variant = fallback
          session.breakpointsDropped = true
          sessionVariant = fallback
          dropped = true
          call = await send(fallback, activeThinking)
        }
        // A Chat seller that refuses its thinking setting with HTTP 400 on the first call is asked without it, once, and
        // every call after it too: its reasoning is then not suppressed, so output that itemises none is not judged.
        if (planned.id === 'g1' && plannedCall.call === 1 && activeThinking !== null && refused400(call) && !stop?.aborted) {
          record.thinkingRefused = refusalOf(call)
          activeThinking = null
          record.thinking = null
          record.reasoningUnsuppressed = true
          call = await send(session.variant, null)
        }
        lastEnded = now()
        call.refPrompt = prompts.get(`${planned.id}#${plannedCall.call}`) ?? null
        if (plannedCall.kind === 'edit' && plannedCall.edit && plannedCall.edit.kept < 1) {
          call.refKept = keptPrompts.get(`${planned.id}#${plannedCall.call}`) ?? null
        }
        call.prices = billingCallPrices(call, pricing)
        if (first && firstVote) {
          // A copy: other sellers' audits store and hash this vote, and this audit still writes to its own call.
          firstVote.resolve({ call: call.usage ? structuredClone(call) : null, nonce, requestIdSalt, thinking: activeThinking })
          firstVote = null
        }
        if (call.usage) {
          failedInRow = 0
        } else if (++failedInRow >= 2) {
          // Two calls in a row without a signed answer: the session ends; the next one starts afresh.
          break
        }
      }
    }
  } finally {
    firstVote?.resolve({ call: null, nonce: '', requestIdSalt: '', thinking: null })
  }
  // Stopped before any call left for the seller: nothing was asked, so a resume asks it (`keepsCarriedBillingRecord`).
  if (stop?.aborted && paidDispatchedRequests(billingSellerRequests(record)).length === 0) record.sessions = []
  // The verdict first: everything it rests on is read before the report-only spend.
  let judgement = judgeBillingCanary(billingCanaryInput(record), rule)
  // Output suspects: the reference counts each delivered answer when enough suspects exist to flag.
  const suspects = judgement.output.suspects
  if (suspects.length >= rule.outputMinFlagCalls && input.askAnswers && !stop?.aborted) {
    // A wait on the reference, not on the seller: off the audit's total time.
    const askAnswers = input.askAnswers
    record.answers = await runOffClock(input.clock, () => measureAnswers(askAnswers, record, suspects, {
      stop,
      retryDelayMs: input.retryDelayMs ?? REFERENCE_RETRY_DELAY_MS,
      sanitizeProvider,
      onFailure: input.onFailure,
      onDebugFailure: input.onDebugFailure,
    }))
    applyAnswers(record, plan)
    judgement = judgeBillingCanary(billingCanaryInput(record), rule)
  }
  if (billingNeedsCrowd(judgement) && input.crowd) {
    try {
      // The crowd runs on its own time limit; waiting for other sellers is no time of this seller's audit.
      const ask = input.crowd
      record.crowd = await runOffClock(input.clock, () => ask(reference))
      judgement = judgeBillingCanary(billingCanaryInput(record), rule)
    } catch (error) {
      if (!(error instanceof BillingCrowdIncomplete)) {
        sanitizeThrownCategory(error, { stopped: stop?.aborted === true, onFailure: input.onFailure, onDebugFailure: input.onDebugFailure, label: 'crowd' })
      }
      const requests = error instanceof BillingCrowdIncomplete ? error.requests : []
      if (requests.length > 0) record.crowdRequests = requests
    }
  }
  // Whether the audit was stopped before the spend is read: a spend read never makes a finished check a stopped one.
  const stoppedBeforePayments = stop?.aborted === true
  if (!stoppedBeforePayments && input.spendReader) {
    // Report only, on its own bounded time and off the audit's: the verdict is already in.
    const limit = AbortSignal.timeout(input.spendTimeoutMs ?? DEFAULT_SPEND_WAIT_TIMEOUT_MS)
    const spendReader = input.spendReader
    await runOffClock(input.clock, () => readPayments(record, { spendReader, peerId: input.peerId, signal: limit }))
    // The payments add what the record reports (`paid`, PAID_ABOVE_USAGE); they never decide its outcome.
    judgement = judgeBillingCanary(billingCanaryInput(record), rule)
  }
  record.judgement = judgement
  record.outcome = judgement.outcome
  record.reason = judgement.reason
  if (stoppedBeforePayments && record.outcome !== 'flag') {
    record.outcome = 'inconclusive'
    record.reason = record.sessions.length === 0 ? STOPPED_BEFORE_BILLING : STOPPED_DURING_BILLING
  }
  return record
}

/** Calls of this process whose answer the buyer marked as covered by the seller's free allowance. */
const freeAllowanceCalls = new WeakSet<BillingCallV1>()
/** Calls of this process whose route also charges per unit, so token prices of 0 do not make them free. */
const unitPricedCalls = new WeakSet<BillingCallV1>()

/**
 * Whether a call cost nothing: the buyer marked its answer as covered by the seller's free allowance, or it was priced at
 * token prices that are all 0 on a route with no unit price. The buyer signs no inference spend for it, so there is no
 * row to wait for. A per-request estimate of 0 is no such proof: it rounds the current answer alone, and on a paid route
 * the buyer can still sign a step for it that holds earlier answers' cost.
 */
function freeCall(call: BillingCallV1): boolean {
  if (call.freeAllowance === true || freeAllowanceCalls.has(call)) return true
  const prices = call.prices
  return !unitPricedCalls.has(call) && prices !== null
    && prices.inputUsdPerMillion === 0 && prices.outputUsdPerMillion === 0 && (prices.cachedInputUsdPerMillion ?? 0) === 0
}

/** The buyer-signed spend of every answered call that was not free, read from the buyer's spend feed. */
async function readPayments(record: BillingV1, input: { spendReader?: RequestSpendReader | null; peerId: string; signal?: AbortSignal }): Promise<void> {
  const reader = input.spendReader
  if (!reader) return
  const calls = record.sessions.flatMap((session) => session.calls).filter((call) => call.usage && call.responseAuth?.requestId && !freeCall(call))
  await Promise.all(calls.map(async (call) => {
    try {
      const paid = await reader.waitForSpend({ requestId: call.responseAuth!.requestId!, sellerPeerId: input.peerId, ...(input.signal ? { signal: input.signal } : {}) })
      call.paidMicroUsd = paid === null ? null : paid.toString()
    } catch {
      call.paidMicroUsd = null
    }
  }))
}

/**
 * The reference's count of each suspect's delivered answer, each answer that counts no input asked again
 * (`askReferenceWithRetries`), within the reference's time limit and the audit's: an answer that never counts any has
 * no count.
 */
async function measureAnswers(
  ask: BillingReferenceAsk,
  record: BillingV1,
  suspects: readonly string[],
  options: {
    stop: AbortSignal | undefined
    retryDelayMs: number
    sanitizeProvider: ProviderLabelSanitizer
    onFailure?: (summary: string) => void
    onDebugFailure?: (detail: FailureDebugDetail) => void
  },
): Promise<BillingAnswerAskV1[]> {
  const texts = suspects.map((id) => ({ id, text: callById(record, id)?.usage?.visibleText ?? '' }))
  const limit = AbortSignal.any([AbortSignal.timeout(REFERENCE_TIME_LIMIT_MS), ...(options.stop ? [options.stop] : [])])
  const { sanitizeProvider } = options
  try {
    const asked = await askReferenceWithRetries(ask, texts.map(({ text }) => referenceBody(messagesOf([BASE_SYSTEM, `${ANSWER_LEAD} ${text}`]))), {
      signal: limit,
      retryDelayMs: options.retryDelayMs,
    })
    return texts.map(({ id, text }, index) => {
      const result = asked?.results[index]
      return { id, text, inputTokens: result && countsInput(result) ? result.inputTokens : null, provider: sanitizeProvider(result?.provider) }
    })
  } catch (error) {
    sanitizeReferenceError(error, { stopped: options.stop?.aborted === true, onFailure: options.onFailure, onDebugFailure: options.onDebugFailure, label: 'answer reference' })
    return texts.map(({ id, text }) => ({ id, text, inputTokens: null, provider: null }))
  }
}

/** Sets each suspect's `refAnswer` from the answers asked: the answer's count over the count of the lead alone. */
function applyAnswers(record: BillingV1, plan: BillingReferencePlan): void {
  for (const call of record.sessions.flatMap((session) => session.calls)) delete call.refAnswer
  for (const [id, refAnswer] of billingRefAnswersFromPlan(record, plan)) {
    const call = callById(record, id)
    if (call) call.refAnswer = refAnswer
  }
}

/** Each suspect's reference count of its answer, from the stored answer asks and the reference's count of the lead. */
export function billingRefAnswers(record: Pick<BillingV1, 'answers' | 'reference' | 'rule'>): Map<string, number | null> {
  return billingRefAnswersFromPlan(record, billingReferencePlan(billingSkeleton(record.reference.seed, record.rule), record.rule))
}

/** Each suspect's reference count of its answer against a plan already built (`billingRefAnswers`). */
function billingRefAnswersFromPlan(record: Pick<BillingV1, 'answers' | 'reference'>, plan: BillingReferencePlan): Map<string, number | null> {
  const { counts } = readReferenceCounts(record.reference, plan)
  const lead = counts?.get(plan.answerBase) ?? null
  const providers = new Set(record.reference.asks.map((ask) => ask.provider))
  return new Map(record.answers.map((answer) => [
    answer.id,
    lead !== null && countsInput(answer) && providers.has(answer.provider) ? Math.max(0, answer.inputTokens! - lead) : null,
  ]))
}

const callById = (record: Pick<BillingV1, 'sessions'>, id: string): BillingCallV1 | undefined => {
  const [session, call] = id.split('#')
  return record.sessions.find((entry) => entry.id === session)?.calls.find((entry) => entry.call === Number(call))
}

/** The audit was stopped while the crowd was asked: nothing is decided. Carries the requests already paid. */
export class BillingCrowdIncomplete extends Error {
  constructor(message: string, readonly requests: PaidRequest[]) {
    super(message)
  }
}

/** The check of one model's sellers in one run (`createBillingScreen`). */
export interface BillingScreen<Settings> {
  /** The skeleton with the reference's counts, measured once: what an audit waits for before the seller's clock starts. */
  ready: (settings: Settings) => Promise<BillingReferenceV1>
  /** One seller's check; never rejects. */
  check: (seller: BillingSeller, settings: Settings, thinking: { suppression: OutputRequestThinking | null; unsuppressed: boolean }, clock?: SellerClock) => Promise<BillingV1>
}

/**
 * The billing check of one model's sellers in one run. The skeleton is written and measured on the reference once
 * (`ready`), and every seller of the run is asked it. A seller's own signed first call is its vote in another seller's
 * crowd; a seller without one is asked the first call once for the crowd, in its own API as its own check would ask
 * it (`chooseBillingVariant`, with the same fallback after a refusal with HTTP 400), and that vote is kept.
 */
export function createBillingScreen<Settings>(input: BillingTiming & {
  /** The audited model name for witness replay-admission matching (`isReplayWitnessService`). */
  model?: string
  /** The crowd, each seller with the APIs it advertises for the service (may list multiple eligible offers per peer). */
  sellers: ReadonlyArray<{ peerId: string; service: string; protocols?: readonly string[]; provider?: string | null }>
  reference: (settings: Settings, sanitizeProvider: ProviderLabelSanitizer) => Promise<BillingReferenceV1>
  /** Maps `settings` (bank) to an isolation key for reference measurements, provider sanitizers, and witness votes. */
  settingsKey?: (settings: Settings) => string
  /** Shared per-measurement provider label sanitizer; created once per bank scope by default. */
  sanitizeProvider?: ProviderLabelSanitizer
  /** Asks the reference to count input (output suspects' answers), on the route of the settings. */
  askAnswers?: (settings: Settings) => BillingReferenceAsk
  proxyBaseUrl: string
  responseAuthReader: ResponseAuthReader
  limiter: AuditTaskLimiter
  spendReader?: RequestSpendReader | null
  spendTag?: string
  rule?: BillingRule
  requestTimeoutMs?: number
  fetchFn?: typeof fetch
  crowdTimeLimitMs?: number
  /** Told once per bank scope when an accusation stands on a reference the model's other sellers do not back. */
  onUnbacked?: (crowd: BillingCrowdV1, reference: number) => void
  /** Receives safe failure categories / HTTP statuses for default warnings. */
  onFailure?: (summary: string) => void
  /** Receives structured failure diagnostics for debug logging only; never stored in evidence. */
  onDebugFailure?: (detail: FailureDebugDetail) => void
}): BillingScreen<Settings> {
  const rule = input.rule ?? BILLING_RULE
  const key = (seller: Pick<BillingSeller, 'peerId'>): string => peerComparisonKey(seller.peerId)
  type Peer = { peerId: string; service: string; serviceAliases?: readonly string[]; protocols?: readonly string[]; provider?: string | null }
  const peers = new Map<string, Peer[]>()
  for (const seller of input.sellers) addPeerOffer(peers, key(seller), seller)
  type Vote = BillingVote
  const measured = (vote: Vote | null): boolean => vote?.request?.usage != null
  interface BankScope {
    sanitizeProvider: ProviderLabelSanitizer
    reference: Promise<BillingReferenceV1> | null
    votes: ReturnType<typeof createCrowdVoteCache<Vote>>
    told: boolean
  }
  const scopes = new Map<string, BankScope>()
  const scopeFor = (settings: Settings): BankScope => {
    const scopeId = (input.settingsKey ?? screenSettingsKey)(settings)
    let scope = scopes.get(scopeId)
    if (!scope) {
      scope = {
        sanitizeProvider: input.sanitizeProvider ?? createProviderLabelSanitizer(),
        reference: null,
        // Each peer/service pair's signed first call for this bank, measured or in flight.
        votes: createCrowdVoteCache<Vote>(measured),
        told: false,
      }
      scopes.set(scopeId, scope)
    }
    return scope
  }
  const ready = (settings: Settings): Promise<BillingReferenceV1> => {
    const scope = scopeFor(settings)
    return (scope.reference ??= input.reference(settings, scope.sanitizeProvider))
  }
  return {
    ready,
    async check(seller, settings, thinking, clock) {
      addPeerOffer(peers, key(seller), seller)
      const scope = scopeFor(settings)
      const own = clock ? { clock, signal: clock.signal } : {}
      // Only ask witnesses replay recognizes (`isReplayWitnessService`), so live collection and replay agree.
      const audited: ReplayAuditedModel = { ...(input.model !== undefined ? { model: input.model } : {}), service: seller.service }
      const witnessAliases = replayWitnessAliases(input.model, seller.service)
      const witnessPeersOf = (): Array<readonly [string, Peer]> => replayWitnessPeers(peers, key(seller), audited)
      const crowd = async (measuredReference: BillingReferenceV1): Promise<BillingCrowdV1> => {
        const witnessPeers = witnessPeersOf()
        const timeLimitMs = input.crowdTimeLimitMs ?? CROWD_TIME_LIMIT_MS
        const deadline = createCrowdDeadline(timeLimitMs, clock?.signal)
        const limit = deadline.signal
        const skeleton = billingSkeleton(measuredReference.seed, rule)
        const requests: PaidRequest[] = []
        const inTime = (vote: Promise<Vote>): Promise<Vote | null> => deadline.waitForVote(vote)
        const askAfresh = async (cacheKey: string, other: Peer): Promise<Vote> => {
          const nonce = billingNonce(randomUUID())
          const requestIdSalt = newRequestIdSalt()
          const planned = billingSessionCalls(skeleton, 'g1', nonce, rule)[0]!
          const asking = {
            ...sellerAskInput(input, { ...other, serviceAliases: witnessAliases }, { signal: limit }),
            ...(other.provider ? { provider: other.provider } : {}),
            ...(input.onFailure ? { onFailure: input.onFailure } : {}),
            ...(input.onDebugFailure ? { onDebugFailure: input.onDebugFailure } : {}),
            label: `crowd ${other.peerId}`,
          }
          // Asked in its own API, so the buyer proxy sends the request as the check wrote it and translates nothing. Each
          // request counts the tries that left the limiter: one still waiting for a slot is never sent.
          const sent: Array<{ call: BillingCallV1; dispatched: number }> = []
          const ask = async (variant: BillingProbeVariant): Promise<BillingCallV1> => {
            const entry = { call: newCall(planned, variant, null), dispatched: 0 }
            sent.push(entry)
            // Each try under its own request ID, as the seller's own first call is sent (`billingProbeRequestId`).
            return sendPlannedCall(asking, { id: 'g1', nonce, requestIdSalt }, planned, entry.call, null, () => { entry.dispatched += 1 })
          }
          const asked = (async (): Promise<Vote> => {
            const variant = chooseBillingVariant({ protocols: [...new Set(other.protocols ?? [])].sort(), model: other.service })
            let request = await ask(variant)
            const fallback = billingFallbackVariant(variant)
            if (fallback && refused400(request) && !limit.aborted) request = await ask(fallback)
            return { peerId: other.peerId, service: other.service, nonce, requestIdSalt, thinking: null, request }
          })().catch(() => ({ peerId: other.peerId, service: other.service, nonce, requestIdSalt, thinking: null, request: null }))
          // Kept before any wait, so a crowd that finds this seller's vote failed too waits for this one.
          scope.votes.track(cacheKey, asked)
          const vote = await inTime(asked)
          for (const { call, dispatched } of sent) if (dispatched > 0) requests.push({ requestCount: dispatched, attemptCosts: [...call.attemptCosts] })
          return vote ?? { peerId: other.peerId, service: other.service, nonce, requestIdSalt, thinking: null, request: null }
        }
        const collected = await Promise.all(witnessPeers.map(async ([peer, other]): Promise<Vote> => {
          const unanswered: Vote = { peerId: other.peerId, service: other.service, nonce: '', requestIdSalt: '', thinking: null, request: null }
          return (await resolveReplayWitnessVote({
            cache: scope.votes,
            peer,
            selectedOffer: other,
            peerOffers: peers.get(peer) ?? [],
            audited,
            waitForVote: inTime,
            askAfresh,
            isMeasured: measured,
            hasReply: (vote) => vote.request !== null,
            askedService: (vote) => vote.service,
            signedService: (vote) => vote.request?.responseAuth?.record?.advertisedService,
          })) ?? unanswered
        }))
        // Preserve audit stop separately; at the crowd's own deadline, return completed signed votes + nulls for
        // pending witnesses so `tallyCrowdVotes` decides identically live and on replay.
        if (clock?.signal.aborted) {
          throw new BillingCrowdIncomplete('the audit was stopped', requests)
        }
        return billingCrowd(collected, measuredReference.count!, rule, requests)
      }
      const record = await runBilling({
        ...sellerAskInput(input, seller, own),
        ...(seller.provider ? { provider: seller.provider } : {}),
        ...(input.gapMs ? { gapMs: input.gapMs } : {}),
        ...(input.pause ? { pause: input.pause } : {}),
        ...(input.now ? { now: input.now } : {}),
        ...(input.retryDelayMs !== undefined ? { retryDelayMs: input.retryDelayMs } : {}),
        ...(input.spendTimeoutMs !== undefined ? { spendTimeoutMs: input.spendTimeoutMs } : {}),
        rule,
        protocols: seller.protocols ?? [],
        pricing: seller.pricing ?? null,
        thinking: thinking.suppression,
        reasoningUnsuppressed: thinking.unsuppressed,
        reference: () => ready(settings),
        sanitizeProvider: scope.sanitizeProvider,
        ...(input.askAnswers ? { askAnswers: input.askAnswers(settings) } : {}),
        crowd,
        spendReader: input.spendReader ?? null,
        ...(input.spendTag ? { spendTag: input.spendTag } : {}),
        ...(input.onFailure ? { onFailure: input.onFailure } : {}),
        ...(input.onDebugFailure ? { onDebugFailure: input.onDebugFailure } : {}),
        // This seller's first call is its vote for the others on the same bank and service, unless one is known already.
        onFirstCallStart: (pending) => {
          scope.votes.rememberIfAbsent(witnessVoteKey(key(seller), seller.service), pending.then(
            (first): Vote => ({ peerId: seller.peerId, service: seller.service, nonce: first.nonce, requestIdSalt: first.requestIdSalt, thinking: first.thinking, request: first.call }),
            (): Vote => ({ peerId: seller.peerId, service: seller.service, nonce: '', requestIdSalt: '', thinking: null, request: null }),
          ))
        },
      })
      if (record.crowd && record.judgement && !record.judgement.referenceBacked && !scope.told && record.reference.count !== null) {
        scope.told = true
        input.onUnbacked?.(record.crowd, record.reference.count)
      }
      return record
    },
  }
}

/** One other seller's first call for the crowd: a stored backer, or one without a signed usage. */
export type BillingVote = Omit<BillingBackerV1, 'request'> & { request: BillingCallV1 | null }

/**
 * The crowd's tally from the votes of the model's other sellers: every measured vote with its signed request, within the
 * line of the reference (`backers`) or off it (`others`), so every count that can change the tally is a signed one.
 */
export function billingCrowd(
  votes: ReadonlyArray<BillingVote>,
  reference: number,
  rule: BillingRule = BILLING_RULE,
  requests: PaidRequest[] = [],
): BillingCrowdV1 {
  const counts = votes.map((vote) => vote.request?.usage?.totalInput ?? null)
  const measuredCounts = counts.filter((count): count is number => count !== null).sort((a, b) => a - b)
  const voters = votes.flatMap((vote): Array<BillingBackerV1 & { within: boolean }> => (
    vote.request?.usage
      ? [{ peerId: vote.peerId, service: vote.service, nonce: vote.nonce, requestIdSalt: vote.requestIdSalt, thinking: vote.thinking, request: vote.request, within: withinLine(vote.request.usage.totalInput, reference, rule) }]
      : []
  ))
  const stored = ({ within: _within, ...voter }: BillingBackerV1 & { within: boolean }): BillingBackerV1 => voter
  return {
    counts: [...measuredCounts, ...new Array<null>(counts.length - measuredCounts.length).fill(null)],
    backers: voters.filter((voter) => voter.within).map(stored),
    others: voters.filter((voter) => !voter.within).map(stored),
    requests,
  }
}

// ── reading a record ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Every request the check sent the audited seller, in order: each session's first call refused for its breakpoints,
 * the first call refused for its thinking setting, then the session's calls.
 */
export function billingSellerRequests(record: BillingV1): SignedSellerRequestV1[] {
  return record.sessions.flatMap((session, index) => [
    ...(session.refused ? [session.refused] : []),
    ...(index === 0 && record.thinkingRefused ? [record.thinkingRefused] : []),
    ...session.calls,
  ])
}

/** Every request the check paid for, in order: the audited seller's (`billingSellerRequests`), then the crowd's. */
export function billingPaidRequests(record: BillingV1): PaidRequest[] {
  return [
    // A call stopped before it left the limiter stays in the record but cost nothing.
    ...paidDispatchedRequests(billingSellerRequests(record)),
    ...(record.crowd?.requests ?? record.crowdRequests ?? []),
  ]
}

export function billingRequestCount(record: BillingV1): number {
  return requestCountOf(billingPaidRequests(record))
}

export function billingCost(record: BillingV1): AuditCostSummaryV1 {
  return costOfRequests(billingPaidRequests(record))
}

/** The cache recognition an audit's summary carries: report and routing evidence only. */
export interface BillingCacheSummary {
  verdict: CacheVerdict
  h: number | null
  hLow: number | null
  hHigh: number | null
  sessions: number
  warmCalls: number
  hits: number
  steadyCalls: number
  steadyMisses: number
  retained7m: number | null
  resumeCalls: number
  resumeHits: number
  editShare: number | null
  systemEditShare: number | null
  laterMessageEditShare: number | null
  branchCalls: number
  branchHits: number
  discountRatio: number | null
  findings: CacheFindingCode[]
}

/** The check as an audit's summary carries it. A flag has its findings and excess, so the reports need not open the evidence. */
export interface BillingSummary {
  rule: string
  outcome: BillingOutcome
  /** The variant the seller's calls were sent as, and the path. */
  protocol: BillingProbeVariant
  path: VerifierProbePath
  breakpointsDropped: boolean
  /** The accusations that made the check flag (empty unless `flag`). */
  diffFindings: BillingFindingCode[]
  /** Input and output billed above the most an honest seller could bill, in tenths of a percent. Set when flagged. */
  inputExcessPercent?: number
  outputExcessPercent?: number
  /** Cache recognition, when the seller was asked. */
  cache?: BillingCacheSummary
}

const rounded = (value: number | null): number | null => (value === null ? null : Math.round(value * 10_000) / 10_000)

/**
 * Whether the check could not judge the seller's output: fewer paid calls whose visible output can be bounded
 * (`outputScreen`) than an output finding needs, or enough others that could be inflated to make one (`skippedOutputSuspect`,
 * and suspects the reference did not count). Reasoning that is on and not itemised does this, whatever the check's outcome,
 * so such a check never clears another auditor's output finding.
 */
export function billingOutputUnjudged(record: Pick<BillingV1, 'judgement' | 'rule' | 'sessions'>): boolean {
  if (!record.judgement) return true
  const paid = record.judgement.output.calls.filter((call) => paidFor(callById(record, call.id), 'outputUsdPerMillion'))
  const open = paid.filter((call) => call.flagged || (call.eligible
    ? call.suspect && call.refAnswer === null
    : skippedOutputSuspect(callById(record, call.id)?.usage ?? null, record.rule)))
  return paid.filter((call) => call.eligible).length < record.rule.outputMinFlagCalls || open.length >= record.rule.outputMinFlagCalls
}

/** Whether no reply the buyer paid input for could be compared with the reference, so the check never clears an input finding. */
export function billingInputUnjudged(record: Pick<BillingV1, 'judgement' | 'sessions'>): boolean {
  return !record.judgement || !record.sessions.some((session) => session.calls.some((call) => (
    call?.usage && (call.refPrompt ?? 0) > 0 && paidFor(call, 'inputUsdPerMillion')
  )))
}

/** Whether the check could not judge the seller's cache reads (`cacheJudged`), so it never clears another auditor's cache finding. */
export function billingCacheUnjudged(record: BillingV1): boolean {
  return !record.judgement || !cacheJudged(billingCanaryInput(record), record.rule)
}

/**
 * The check's accusations that hold on the replies the buyer paid for. The others stay in the record and raise no billing bit
 * (`projectBilling`): nobody was charged for what they show. Input and output need as many paid calls as the judge asks for.
 * A read above everything sent on its own call stands on one paid call. The other cache findings rest on other calls too (a
 * prefix every conversation shares, an earlier prompt), so one unpaid call among all the cache findings name leaves them undecided.
 */
export function billingPaidFindings(record: BillingV1): BillingFindingCode[] {
  const { judgement, rule } = record
  if (!judgement) return []
  const paid = (id: string) => paidFor(callById(record, id), 'inputUsdPerMillion')
  const callsOf = (code: BillingFindingCode) => judgement.findings.find((finding) => finding.code === code)?.calls ?? []
  const readsPaid = judgement.findings.filter((finding) => IMPOSSIBLE_CACHE_CODES.has(finding.code)).every((finding) => finding.calls.every(paid))
  return judgement.diffFindings.filter((code) => {
    if (code === 'OUTPUT_INFLATED') {
      return callsOf(code).filter((id) => paidFor(callById(record, id), 'outputUsdPerMillion')).length >= rule.outputMinFlagCalls
    }
    return IMPOSSIBLE_CACHE_CODES.has(code) && code !== 'CACHED_ABOVE_INPUT' ? readsPaid : callsOf(code).some(paid)
  })
}

export function summarizeBilling(record: BillingV1): BillingSummary {
  const protocol = record.sessions[record.sessions.length - 1]?.variant ?? record.variant
  const judgement = record.judgement
  const summary: BillingSummary = {
    rule: record.rule.id,
    outcome: record.outcome,
    protocol,
    path: billingPathOf(protocol),
    breakpointsDropped: record.sessions.some((session) => session.breakpointsDropped),
    diffFindings: record.outcome === 'flag' && judgement ? [...judgement.diffFindings] : [],
  }
  if (record.outcome === 'flag' && judgement) {
    if (judgement.bill.fairInputMicroUsd > 0) summary.inputExcessPercent = judgement.bill.inputExcessPercent
    if (judgement.bill.fairOutputMicroUsd > 0) summary.outputExcessPercent = judgement.bill.outputExcessPercent
  }
  if (judgement) {
    const cache = judgement.cache
    summary.cache = {
      verdict: cache.verdict, h: rounded(cache.h), hLow: rounded(cache.hLow), hHigh: rounded(cache.hHigh),
      sessions: cache.sessions, warmCalls: cache.warmCalls, hits: cache.hits, steadyCalls: cache.steadyCalls, steadyMisses: cache.steadyMisses,
      retained7m: rounded(cache.retained7m), resumeCalls: cache.resumeCalls, resumeHits: cache.resumeHits,
      editShare: rounded(cache.editShare), systemEditShare: rounded(cache.systemEditShare), laterMessageEditShare: rounded(cache.laterMessageEditShare),
      branchCalls: cache.branchCalls, branchHits: cache.branchHits, discountRatio: rounded(cache.discountRatio),
      findings: cache.findings.map((finding) => finding.code),
    }
  }
  return summary
}

const DIFF_WORDS: Readonly<Record<string, string>> = Object.freeze({
  INFLATED_INPUT: 'input billed above the prompt',
  UNSTABLE_OVERHEAD: 'an overhead that changes between turns',
  OUTPUT_INFLATED: 'output billed above the delivered answer',
  CACHED_ABOVE_INPUT: 'cache reads above the whole input',
  READ_PAST_EDIT: 'cache reads past an edit',
  READ_ABOVE_PREFIX: 'cache reads above the earlier prompt',
  FIRST_CALL_READ: 'cache reads on a first call behind a fresh nonce',
})

/** A flag in plain words, from a summary, for the run log and the model report. */
export function describeBillingSummary(summary: BillingSummary): string {
  if (summary.diffFindings.length === 0) return `billing: it bills more than its signed usage supports, on ${summary.protocol}`
  const parts = summary.diffFindings.map((code) => `${DIFF_WORDS[code] ?? code} (${code})`)
  const excess: string[] = []
  if (summary.diffFindings.includes('INFLATED_INPUT') && summary.inputExcessPercent !== undefined && summary.inputExcessPercent > 0) {
    excess.push(`input +${summary.inputExcessPercent}%`)
  }
  if (summary.diffFindings.includes('OUTPUT_INFLATED') && summary.outputExcessPercent !== undefined && summary.outputExcessPercent > 0) {
    excess.push(`output +${summary.outputExcessPercent}%`)
  }
  return `billing: ${parts.join(', ')}${excess.length > 0 ? `, ${excess.join(', ')} over the honest bill` : ''} on ${summary.protocol}`
}

/** A flag in plain words, from the record, with the calls it is about. */
export function describeBillingFlag(record: BillingV1): string {
  const summary = summarizeBilling(record)
  const judgement = record.judgement
  const calls = judgement
    ? [...new Set(judgement.findings.filter((finding) => judgement.diffFindings.includes(finding.code)).flatMap((finding) => finding.calls))]
    : []
  return `billing check (${record.rule.id}): ${describeBillingSummary(summary)}${calls.length > 0 ? ` (calls ${calls.join(', ')})` : ''}`
}

// ── validation ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Whether a signed request is the call's request: its path, and its body member for member, turn for turn and part for
 * part the body the check sends (the conversation, its breakpoints, the reply limit, the thinking setting, the cache
 * key, `store` and `stream`), so a request the seller signed with any other member (tools, a response schema, another
 * limit, a reasoning setting) is not the call's. Only `model` may differ: the buyer proxy names the service the seller
 * was routed under, which the seller signs as its advertised service.
 */
function signedForCall(exchange: SignedBillingExchange, advertisedService: unknown, expected: ReturnType<typeof buildBillingRequest>): boolean {
  if (exchange.requestPath !== expected.path) return false
  // A member named twice (or spelled with escapes) reads differently to two parsers: refused, as in the signed answer.
  if (!strictJsonMembers(exchange.requestBody)) return false
  const signed = parseObject(exchange.requestBody)
  if (!signed) return false
  const { model, ...rest } = signed
  const { model: wantedModel, ...wanted } = JSON.parse(JSON.stringify(expected.body)) as Record<string, unknown>
  if (typeof model !== 'string' || (model !== wantedModel && model !== advertisedService)) return false
  return canonicalJsonStringify(rest) === canonicalJsonStringify(wanted)
}

const sameJson = (left: unknown, right: unknown): boolean => canonicalJsonStringify(left ?? null) === canonicalJsonStringify(right ?? null)

/**
 * Whether a stored thinking setting is one the audit's discovery can send on Chat, as the questions' signed batches are
 * held (`isDiscoveryMember`, `isDiscoveryPrefill`): none, or override members and a prefill discovery sends, beside the
 * name of the strategy that chose them. Anything else (tools, a response schema, a reasoning level discovery never
 * sends, a prefill of the auditor's own) would be input the seller bills that the record names as a setting.
 */
function isDiscoveryThinking(thinking: unknown): boolean {
  if (thinking === null || thinking === undefined) return true
  if (!isRecord(thinking) || Object.keys(thinking).some((key) => key !== 'overrides' && key !== 'assistantPrefill' && key !== 'strategy')) return false
  const { overrides, assistantPrefill, strategy } = thinking
  if (strategy !== undefined && strategy !== null && typeof strategy !== 'string') return false
  if (overrides !== undefined && !isRecord(overrides)) return false
  if (overrides !== undefined && !Object.entries(overrides).every(([member, value]) => isDiscoveryMember(member, value, 'openai-chat-completions'))) return false
  if (assistantPrefill !== undefined && (typeof assistantPrefill !== 'string' || !isDiscoveryPrefill(assistantPrefill))) return false
  // A setting that sends nothing is stored as none.
  return (overrides !== undefined && Object.keys(overrides).length > 0) || assistantPrefill !== undefined
}

/**
 * Checks that a stored record follows from what it stores: the rule is one this CLI knows; the reference's asks are the
 * skeleton's plan and its count follows from them; the variant is the one the seller's advertised APIs choose and every
 * session runs it (or the fallback after a refusal with HTTP 400), and a thinking setting refused on the first call is
 * dropped from every call, its reasoning unsuppressed; every call is its session's planned call, in order,
 * with the planned edit; every signed request is that call's request (path, conversation, breakpoints) under the
 * session's nonce, and every usage is the one its signed answer gives; every reference count, price, answer count and
 * crowd backer follows from the record; and the judgement is the judge's. Throws otherwise. It does not verify the
 * signatures again.
 */
export function validateBilling(
  record: BillingV1,
  context: { auditedPeerId?: string; auditedService: string; model?: string },
): void {
  const rule = billingRuleById(record.rule?.id)
  if (!rule || !sameJson(rule, record.rule)) throw new Error('billing check uses an unknown rule')
  const reference = record.reference
  if (!reference || typeof reference !== 'object' || typeof reference.seed !== 'string' || !/^[0-9a-f]{16}$/.test(reference.seed)) {
    throw new Error('billing check has no skeleton')
  }
  if (Object.hasOwn(reference, 'upstream')) {
    throw new Error('billing check reference must not store upstream metadata')
  }
  const skeleton = billingSkeleton(reference.seed, rule)
  if (!isBillingPromptText(skeleton.system)) throw new Error('billing check asks a skeleton the rule does not')
  const plan = billingReferencePlan(skeleton, rule)
  const recounted = withReferenceCount({ ...reference, count: null, firstCallCached: 0, failure: null }, plan)
  if (recounted.count !== reference.count || recounted.firstCallCached !== reference.firstCallCached) {
    throw new Error('billing check: the reference\'s count does not follow from its asks')
  }
  if (!Array.isArray(record.protocols) || typeof record.service !== 'string') throw new Error('billing check does not name the seller\'s service and APIs')
  // The record is of the audited seller's service: its name chooses the API asked, so a record under another model's name
  // would be judged by that model's rules.
  const audited = { ...(context.model !== undefined ? { model: context.model } : {}), service: context.auditedService }
  if (record.service !== context.auditedService && !isReplayWitnessService(record.service, audited)) {
    throw new Error('billing check was asked as another service than the one audited')
  }
  if (record.variant !== chooseBillingVariant({ protocols: record.protocols, model: record.service })) {
    throw new Error('billing check asked the seller in another API than the ones it advertises choose')
  }
  if (!carriesThinking(record.variant)) {
    if (record.thinking !== null) throw new Error('billing check stores a thinking setting on calls that carry none')
  } else if (!isDiscoveryThinking(record.thinking)) throw new Error('billing check: the seller\'s thinking setting is not one discovery sends')
  if (!carriesThinking(record.variant) && record.reasoningUnsuppressed !== true) {
    throw new Error('billing check judges reasoning as suppressed on calls that carry no thinking setting')
  }
  if (!Array.isArray(record.sessions) || !Array.isArray(record.answers)) throw new Error('billing check is not well formed')
  if (reference.count === null) {
    if (record.sessions.length > 0 || record.answers.length > 0 || record.crowd || record.crowdRequests || record.thinkingRefused !== undefined) {
      throw new Error('billing check asked the seller without a reference')
    }
    if (record.judgement !== null || record.outcome !== 'inconclusive') throw new Error(`billing check outcome ${record.outcome} does not follow from a missing reference (inconclusive)`)
    return
  }
  const { prompts, keptPrompts } = referenceMapsFromPlan(reference, plan)
  // Sessions: a prefix of the plan, each a prefix of its calls.
  if (record.sessions.length > BILLING_SESSIONS.length) throw new Error('billing check sent more sessions than the rule has')
  const nonces = new Set<string>([reference.seed])
  // Every session and crowd vote derives its request IDs with a secret of its own.
  const salts = new Set<string>()
  let expectedVariant = record.variant
  let dropped = false
  const allRequests: SignedSellerRequestV1[] = []
  // Every request ID a seller signed, the audited seller's calls and refusals and the crowd's votes alike: one signed
  // answer is never stored twice.
  const signedRequestIds = new Set<string>()
  const signedOnce = (request: SignedSellerRequestV1, where: string): void => {
    const id = signedRecordRequestId(request)
    if (id === null) return
    if (signedRequestIds.has(id)) throw new Error(`${where}: one signed answer is stored more than once`)
    signedRequestIds.add(id)
  }
  // A refused thinking setting: the first call of a Chat variant, sent again with none, every call after it too. With
  // breakpoints sent, an HTTP 400 drops them first, so the thinking refusal follows the first session's own refusal.
  if (record.thinkingRefused !== undefined) {
    const first: unknown = record.sessions[0]
    if (!isStoredRefusal(record.thinkingRefused) || !carriesThinking(record.variant)
      || !isRecord(first) || !Array.isArray(first['calls']) || first['calls'].length === 0
      || (billingFallbackVariant(record.variant) !== null && first['refused'] === undefined)) {
      throw new Error('billing check stores a thinking refusal the rule does not fall back from')
    }
    if (record.thinking !== null) throw new Error('billing check did not drop its thinking setting after the refusal')
    if (record.reasoningUnsuppressed !== true) throw new Error('billing check judges reasoning as suppressed after dropping its thinking setting')
    allRequests.push(record.thinkingRefused)
    signedOnce(record.thinkingRefused, 'billing check thinking refusal')
  } else if (record.thinking === null && record.reasoningUnsuppressed !== true) {
    throw new Error('billing check judges reasoning as suppressed on calls that carry no thinking setting')
  }
  for (const [index, session] of record.sessions.entries()) {
    const planned = BILLING_SESSIONS[index]!
    const where = `billing check session ${planned.id}`
    if (!isRecord(session) || session.id !== planned.id || session.kind !== planned.kind) throw new Error(`${where} is not the rule's session`)
    if (typeof session.nonce !== 'string' || !/^[0-9a-f]{16}$/.test(session.nonce) || nonces.has(session.nonce)) throw new Error(`${where} does not lead with a fresh nonce`)
    nonces.add(session.nonce)
    if (!isRequestIdSalt(session.requestIdSalt) || salts.has(session.requestIdSalt)) throw new Error(`${where} has no request ID secret of its own`)
    salts.add(session.requestIdSalt)
    // A refusal is of the session's first call, which is sent again in its place.
    if (session.refused !== undefined) {
      const fallback = billingFallbackVariant(expectedVariant)
      if (!fallback || !isStoredRefusal(session.refused) || !Array.isArray(session.calls) || session.calls.length === 0) {
        throw new Error(`${where} stores a refusal the rule does not fall back from`)
      }
      if (session.variant !== fallback || session.breakpointsDropped !== true) throw new Error(`${where} did not fall back after the refusal`)
      allRequests.push(session.refused)
      signedOnce(session.refused, `${where} refusal`)
      expectedVariant = fallback
      dropped = true
    } else if (session.variant !== expectedVariant || session.breakpointsDropped !== dropped) {
      throw new Error(`${where} was not sent as the rule's variant`)
    }
    const sessionPlan = billingSessionCalls(skeleton, planned.id, session.nonce, rule)
    if (!Array.isArray(session.calls) || session.calls.length > sessionPlan.length) throw new Error(`${where} sent more calls than the rule has`)
    for (const [position, call] of session.calls.entries()) {
      const expected = sessionPlan[position]!
      const at = `${where} call ${expected.call}`
      if (call.call !== expected.call || call.kind !== expected.kind || !sameJson(call.edit, expected.edit)) throw new Error(`${at} is not the rule's call`)
      if (call.variant !== session.variant) throw new Error(`${at} was not sent as its session's variant`)
      if (position === 0 ? call.gapS !== null : !(typeof call.gapS === 'number' && Number.isFinite(call.gapS) && call.gapS >= 0)) throw new Error(`${at} has no gap`)
      if (call.refPrompt !== (prompts.get(`${planned.id}#${expected.call}`) ?? null)) throw new Error(`${at}: its reference count does not follow from the reference`)
      if (expected.kind === 'edit' && expected.edit && expected.edit.kept < 1) {
        if (call.refKept !== (keptPrompts.get(`${planned.id}#${expected.call}`) ?? null)) throw new Error(`${at}: its unchanged-prefix reference count does not follow from the reference`)
      } else if (call.refKept !== undefined) throw new Error(`${at}: stores an unchanged-prefix count on a call that has none`)
      if (!sameJson(call.prices, billingCallPrices(call, record.pricing))) throw new Error(`${at}: its prices are not the ones it was billed at`)
      if (call.paidMicroUsd !== null && !(typeof call.paidMicroUsd === 'string' && /^(0|[1-9][0-9]{0,30})$/.test(call.paidMicroUsd))) throw new Error(`${at}: its payment is not a whole number of micro-USDC`)
      if (call.paidMicroUsd !== null && call.usage === null) throw new Error(`${at}: a payment is stored for a call without a signed answer`)
      // Each signed exchange is decoded once, and read only as the call's request. One on another path is a request the
      // buyer proxy translated to another API: no usage of the call's is read from it. One on the call's own path must
      // be the call's request, member for member.
      const exchange = signedExchange(call)
      const request = billingCallRequest({ variant: call.variant, service: record.service, view: expected.view, nonce: session.nonce, requestIdSalt: session.requestIdSalt, thinking: record.thinking })
      const asSent = exchange !== null && signedForCall(exchange, call.responseAuth?.record?.advertisedService, request)
      const usage = asSent ? readBillingExchange(exchange) : null
      if (!sameJson(usage, call.usage)) {
        if (!asSent && call.usage !== null) throw new Error(`${at}: the seller's signed request is not the call's request`)
        throw new Error(`${at}: its usage is not the one in its signed response`)
      }
      if (exchange !== null && !asSent && exchange.requestPath === request.path) throw new Error(`${at}: the seller's signed request is not the call's request`)
      if (call.freeAllowance !== undefined && call.freeAllowance !== true) {
        throw new Error(`${at}: its free-allowance flag must be omitted or true`)
      }
      const expectedFreeAllowance = usage !== null && signedFreeAllowance(call)
      if ((call.freeAllowance ?? false) !== expectedFreeAllowance) {
        throw new Error(`${at}: its free-allowance coverage does not match its signed response`)
      }
      // The request ID the seller signed is one of the call's tries (`billingProbeRequestId`): it is what says whether
      // the answer is of a retry (`billingCanaryInput`), so it must be the call's own.
      const signedId = signedRecordRequestId(call)
      if (signedId !== null) {
        if (call.responseAuth?.requestId !== signedId) throw new Error(`${at}: the request ID beside its signed answer is not the one the seller signed`)
        const validIds = billingAttemptIds({
          salt: session.requestIdSalt, nonce: session.nonce, sessionId: planned.id, call: expected.call, variant: call.variant,
          hasThinking: carriesThinking(call.variant) && record.thinking !== null,
        })
        if (!validIds.includes(signedId)) throw new Error(`${at}: the seller's signed request ID does not match the probe's attempt schedule`)
      } else if (exchange !== null || call.usage !== null) {
        throw new Error(`${at}: its signed answer names no request ID`)
      }
      signedOnce(call, at)
      allRequests.push(call)
    }
  }
  assertRequestIdentities(allRequests, {
    duplicateAttempt: 'billing check counts one request more than once',
    duplicateAuthenticated: 'billing check counts one signed answer more than once',
    authenticatedNotAttempt: 'billing check stores a signed answer of a request it did not send',
    authenticatedMismatch: 'billing check stores a request ID beside a signed answer that is not the one its seller signed',
  })
  // Output suspects' answers: exactly the suspects', each the delivered answer (the screen reads no answer count).
  const canary = billingCanaryInput(record)
  const suspects = outputSuspects(canary, rule)
  if (record.answers.length > 0 && (record.answers.length !== suspects.length || record.answers.some((answer, index) => answer.id !== suspects[index]))) {
    throw new Error('billing check counts answers that are not its output suspects\'')
  }
  for (const answer of record.answers) {
    if (answer.text !== (callById(record, answer.id)?.usage?.visibleText ?? '')) throw new Error(`billing check answer ${answer.id} is not the delivered answer`)
  }
  const refAnswers = billingRefAnswersFromPlan(record, plan)
  for (const session of record.sessions) {
    for (const call of session.calls) {
      const id = `${session.id}#${call.call}`
      // A count not asked for is undefined; one asked for that could not be read stays null.
      const wanted = refAnswers.get(id)
      if (call.refAnswer !== wanted) throw new Error(`billing check call ${id}: its answer count does not follow from the answers asked`)
    }
  }
  // The crowd, asked only when an accusation rests on the reference.
  const withoutCrowd = judgeBillingCanary({ ...canary, crowd: null }, rule)
  const needsCrowd = billingNeedsCrowd(withoutCrowd)
  if (record.crowdRequests && (record.crowd || !needsCrowd)) throw new Error('billing check stores the requests of a crowd it does not leave undecided')
  if (record.crowd) {
    if (!needsCrowd) throw new Error('billing check stores a crowd no accusation rests on')
    // Every vote is about the audited model: the reference's model, or the service the record was asked as.
    validateBillingCrowd(record.crowd, record, skeleton, rule, nonces, salts, new Set(allRequests.flatMap((request) => request.requestIds)), context.auditedPeerId, {
      audited, signedOnce,
    })
  }
  const judgement = judgeBillingCanary(canary, rule)
  if (!sameJson(judgement, record.judgement)) throw new Error('billing check judgement does not follow from its calls')
  const stopped = record.outcome === 'inconclusive' && judgement.outcome !== 'flag'
    && record.reason === (record.sessions.length === 0 ? STOPPED_BEFORE_BILLING : STOPPED_DURING_BILLING)
  if (!stopped && (record.outcome !== judgement.outcome || record.reason !== judgement.reason)) {
    throw new Error(`billing check outcome ${record.outcome} does not follow from its calls (${judgement.outcome})`)
  }
}

/**
 * The crowd against its tallies: every measured count is a vote with its signed first call, one backer per count within
 * the line and one other per count off it, each another peer's own, signed by it, under a fresh nonce. A count no signed
 * first call stands behind is refused: it could outvote the backers.
 */
function validateBillingCrowd(
  crowd: BillingCrowdV1,
  record: BillingV1,
  skeleton: BillingSkeleton,
  rule: BillingRule,
  nonces: Set<string>,
  salts: Set<string>,
  requestIds: Set<string>,
  auditedPeerId: string | undefined,
  bind: { audited: ReplayAuditedModel; signedOnce: (request: SignedSellerRequestV1, where: string) => void },
): void {
  const count = record.reference.count!
  if (!Array.isArray(crowd.counts) || !Array.isArray(crowd.backers) || !Array.isArray(crowd.others) || !Array.isArray(crowd.requests)) {
    throw new Error('billing check crowd is not well formed')
  }
  const measured = crowd.counts.filter((value): value is number => value !== null)
  if (measured.some((value) => !isCount(value)) || measured.some((value, index) => index > 0 && value < measured[index - 1]!)
    || crowd.counts.slice(measured.length).some((value) => value !== null)) {
    throw new Error('billing check crowd counts are not in order')
  }
  const agree = measured.filter((value) => withinLine(value, count, rule)).length
  if (crowd.backers.length !== agree) throw new Error(`billing check crowd counts ${agree} seller(s) within the line but holds the signed answers of ${crowd.backers.length}`)
  const off = measured.length - agree
  if (crowd.others.length !== off) throw new Error(`billing check crowd counts ${off} seller(s) off the line but holds the signed answers of ${crowd.others.length}`)
  const peers = new Set(auditedPeerId ? [peerComparisonKey(auditedPeerId)] : [])
  const verified: number[] = []
  const check = (voter: BillingBackerV1, where: string, within: boolean): void => {
    if (!isRecord(voter) || typeof voter.peerId !== 'string' || peers.has(peerComparisonKey(voter.peerId))) throw new Error(`${where} is the audited seller or another seller of the crowd`)
    peers.add(peerComparisonKey(voter.peerId))
    if (typeof voter.nonce !== 'string' || !/^[0-9a-f]{16}$/.test(voter.nonce) || nonces.has(voter.nonce)) throw new Error(`${where} does not lead with a fresh nonce`)
    nonces.add(voter.nonce)
    if (!isRequestIdSalt(voter.requestIdSalt) || salts.has(voter.requestIdSalt)) throw new Error(`${where} has no request ID secret of its own`)
    salts.add(voter.requestIdSalt)
    const request = voter.request
    if (!request || request.call !== 1 || request.kind !== 'cold' || !BILLING_PROBE_VARIANTS.includes(request.variant) || !Array.isArray(request.requestIds)) {
      throw new Error(`${where} is not a first call`)
    }
    if (!carriesThinking(request.variant)) {
      if (voter.thinking !== null) throw new Error(`${where}: stores a thinking setting on a call that carries none`)
    } else if (!isDiscoveryThinking(voter.thinking)) throw new Error(`${where}: its thinking setting is not one discovery sends`)
    // The signed exchange, decoded once: its usage and its request.
    const exchange = signedExchange(request)
    const usage = exchange ? readBillingExchange(exchange) : null
    if (!exchange || !usage || !sameJson(usage, request.usage)) throw new Error(`${where}: its usage is not the one in its signed response`)
    // A vote about the audited model: asked and signed under names replay recognizes (`isReplayWitnessService`).
    if (typeof voter.service !== 'string' || !isReplayWitnessService(voter.service, bind.audited)) throw new Error(`${where} was asked for another model than the one audited`)
    if (!isReplayWitnessService(request.responseAuth?.record?.advertisedService, bind.audited)) throw new Error(`${where}: its response is signed for another model than the one audited`)
    const planned = billingSessionCalls(skeleton, 'g1', voter.nonce, rule)[0]!
    const expected = billingCallRequest({ variant: request.variant, service: voter.service, view: planned.view, nonce: voter.nonce, requestIdSalt: voter.requestIdSalt, thinking: voter.thinking ?? null })
    if (!signedForCall(exchange, request.responseAuth?.record?.advertisedService, expected)) throw new Error(`${where}: its signed request is not the first call`)
    const signer = request.responseAuth?.record?.sellerPeerId
    if (typeof signer !== 'string' || peerComparisonKey(signer) !== peerComparisonKey(voter.peerId)) throw new Error(`${where}: its response is not signed by it`)
    // The request ID it signed is one its first call's tries are sent under (`billingProbeRequestId`).
    const signedId = signedRecordRequestId(request)
    if (signedId === null || request.responseAuth?.requestId !== signedId || !request.requestIds.includes(signedId)) {
      throw new Error(`${where}: its signed request ID is not the one stored with it`)
    }
    const validIds = billingAttemptIds({
      salt: voter.requestIdSalt, nonce: voter.nonce, sessionId: 'g1', call: 1, variant: request.variant,
      hasThinking: carriesThinking(request.variant) && (voter.thinking ?? null) !== null,
    })
    if (!validIds.includes(signedId)) throw new Error(`${where}: the seller's signed request ID does not match the probe's attempt schedule`)
    bind.signedOnce(request, where)
    for (const id of request.requestIds) {
      if (requestIds.has(id)) throw new Error(`${where}: counts a request more than once`)
      requestIds.add(id)
    }
    if (withinLine(usage.totalInput, count, rule) !== within) {
      throw new Error(within ? `${where} does not count within the line of the reference` : `${where} counts within the line of the reference`)
    }
    verified.push(usage.totalInput)
  }
  for (const [index, backer] of crowd.backers.entries()) check(backer, `billing check backing seller ${index + 1}`, true)
  for (const [index, other] of crowd.others.entries()) check(other, `billing check crowd seller ${index + 1} off the reference`, false)
  // Every measured count, and no other, is one a signed first call stands behind.
  verified.sort((left, right) => left - right)
  if (!sameJson(verified, measured)) throw new Error('billing check crowd counts are not the ones its sellers signed')
}

/** Whether a stored value has the record's shape. */
export function isBillingRecord(value: unknown): value is BillingV1 {
  if (!isRecord(value)) return false
  const record = value as Partial<BillingV1>
  return isRecord(record.rule) && typeof record.rule.id === 'string'
    && (record.outcome === 'clean' || record.outcome === 'flag' || record.outcome === 'inconclusive')
    && (record.reason === null || typeof record.reason === 'string')
    && isRecord(record.reference) && typeof record.reference.seed === 'string' && Array.isArray(record.reference.asks)
    && (record.reference.count === null || typeof record.reference.count === 'number')
    && Array.isArray(record.sessions) && Array.isArray(record.answers) && Array.isArray(record.protocols)
    && typeof record.variant === 'string' && typeof record.service === 'string'
    && (record.judgement === null || isRecord(record.judgement))
}

// ── rules fingerprint ────────────────────────────────────────────────────────────────────────────────────────────

/** An unverified prefix billed as no extra input, with the given conditions, for `needsCrowd`. */
function sampleCrowdNeed(
  conditions: Pick<FixedPrefixExoneration, 'boundedByFullEdit' | 'stableAcrossSessions' | 'fullEditRetried' | 'fitsEveryPrompt'>,
  findings: BillingFindingCode[] = [],
): Pick<BillingJudgement, 'findings' | 'fixedPrefix'> {
  return {
    findings: findings.map((code) => ({ code, calls: [], detail: '' })),
    fixedPrefix: {
      status: 'unverified', honestFixedPrefix: 3_072, allowance: 1_024, fullEditRead: conditions.boundedByFullEdit === null ? null : 3_072,
      coveredByExtraInput: false, calls: ['g0#1', 'g1#1', 'x1#1'], ...conditions,
    },
  }
}

const SAMPLE_CROWD_NEEDS: ReadonlyArray<Pick<BillingJudgement, 'findings' | 'fixedPrefix'>> = [
  sampleCrowdNeed({ boundedByFullEdit: true, stableAcrossSessions: true }),
  sampleCrowdNeed({ boundedByFullEdit: false, stableAcrossSessions: false, fitsEveryPrompt: true }),
  sampleCrowdNeed({ boundedByFullEdit: null, stableAcrossSessions: true, fullEditRetried: true }),
  sampleCrowdNeed({ boundedByFullEdit: true, stableAcrossSessions: null }),
  sampleCrowdNeed({ boundedByFullEdit: null, stableAcrossSessions: true }),
  sampleCrowdNeed({ boundedByFullEdit: true, stableAcrossSessions: true }, ['REFERENCE_NOT_BACKED']),
]

/**
 * The check's block of the rules fingerprint: its rule, the judge's own block, and what this module gives for fixed
 * inputs: the skeleton's plan (its calls, edits and reference asks for a fixed seed), the variant each set of
 * advertised APIs chooses, the fallback, and how a call's reference count follows from the asks.
 */
export function billingFingerprint(): Record<string, unknown> {
  const seed = '0123456789abcdef'
  const skeleton = billingSkeleton(seed)
  const plan = billingReferencePlan(skeleton)
  const reference: BillingReferenceV1 = {
    seed, count: null, firstCallCached: 0, failure: null,
    asks: plan.asks.map((ask, index) => ({ key: ask.key, inputTokens: 100 + index * 37, cachedRead: index === 2 ? 64 : null, provider: 'Provider-A' })),
  }
  const counted = withReferenceCount(reference, plan)
  const { prompts, keptPrompts } = referenceMapsFromPlan(counted, plan)
  // The same asks with a large read on the first call's ask, asked again, and on asks that share a prefix with an
  // earlier one: only the full-edit ask's read, asked once, is the reference's own first-call cache.
  const fullEdit = plan.formulas.get('x1#6')!.plus[0]!
  const retried = withReferenceCount({
    ...reference,
    asks: reference.asks.map((ask) => (ask.key === plan.first
      ? { ...ask, cachedRead: 900, retried: true as const }
      : { ...ask, cachedRead: ask.key === fullEdit ? 48 : 700 })),
  }, plan)
  return {
    rule: BILLING_RULE,
    judge: billingJudgeFingerprint(),
    // Whether a judgement asks the crowd: a bounded stable prefix, bounded partial hits and a stable prefix whose full
    // edit was retried do not; a single read above the allowance, an unbounded prefix and an unbacked reference do.
    needsCrowd: SAMPLE_CROWD_NEEDS.map(billingNeedsCrowd),
    maxTokens: BILLING_MAX_TOKENS,
    referenceMaxTokens: REFERENCE_MAX_TOKENS,
    base: [BASE_SYSTEM, BASE_USER, ANSWER_LEAD],
    skeleton: createHash('sha256').update(canonicalJsonStringify(skeleton)).digest('hex'),
    // One fixed seed per workspace shape, so editing any system-prompt shape moves the compat rules hash.
    workspaceShapes: workspaceShapeSeeds().map((shapeSeed) => [
      workspaceShapeOf(shapeSeed),
      shapeSeed,
      createHash('sha256').update(systemPrompt(shapeSeed)).digest('hex'),
    ]),
    sessions: BILLING_SESSIONS.map((session) => [session.id, session.kind, billingSessionCalls(skeleton, session.id, 'fedcba9876543210').map((call) => [
      call.call, call.kind, call.edit ?? null, createHash('sha256').update(canonicalJsonStringify(piecesOf(call.view))).digest('hex').slice(0, 16),
    ])]),
    referencePlan: plan.asks.map((ask) => ask.key),
    formulas: [...plan.formulas].map(([id, formula]) => [id, formula.plus, formula.minus]),
    referenceCounts: [counted.count, counted.firstCallCached, [...prompts]],
    // How each partial edit's unchanged prefix is counted, and what the sample counts give for it.
    keptFormulas: [...plan.keptFormulas].map(([id, formula]) => [id, formula.plus, formula.minus]),
    referenceKept: [...keptPrompts],
    freshPrefixKeys: [...plan.freshPrefixKeys],
    retriedReference: [retried.count, retried.firstCallCached],
    // The request ID of each try of a call (`billingProbeRequestId`), under two secrets: what says whether a signed
    // answer is of a retry, and that the secret changes every ID.
    probeRequestIds: SAMPLE_PROBE_SALTS.map((salt) => SAMPLE_PROBE_REQUESTS.map(([sessionId, call, variant, hasThinking, attempt]) => (
      billingProbeRequestId({ salt, nonce: 'fedcba9876543210', sessionId, call, variant, hasThinking, attempt })
    ))),
    cacheKey: SAMPLE_PROBE_SALTS.map((salt) => billingCacheKey('fedcba9876543210', salt)),
    variants: SAMPLE_PROTOCOLS.map(([protocols, model]) => chooseBillingVariant({ protocols, model })),
    claude: ['claude-sonnet-5', 'anthropic/claude-opus', 'gpt-5', 'claudette'].map(isClaudeModel),
    fallback: BILLING_PROBE_VARIANTS.map(billingFallbackVariant),
    paths: BILLING_PROBE_VARIANTS.map(billingPathOf),
    // No setting, then each strategy's own setting as stored (its name beside the members it sends).
    reasoningOn: [null, ...SAMPLE_STRATEGIES.map((strategy) => {
      const { overrides, assistantPrefill } = thinkingStrategyRequest(strategy)
      return { strategy, overrides, ...(assistantPrefill ? { assistantPrefill } : {}) }
    }),
    // Members that are no level decide over the strategy's name.
    { strategy: 'chat-reasoning-effort-low', overrides: { enable_thinking: false } },
    ].map((thinking) => [thinking?.strategy ?? null, thinkingLeavesReasoningOn(thinking)]),
  }
}

const SAMPLE_PROBE_SALTS: readonly string[] = ['00112233445566778899aabbccddeeff', 'ffeeddccbbaa99887766554433221100']

/** One deterministic seed for each workspace shape (0 to `WORKSPACE_SHAPE_COUNT` - 1), in shape order. */
function workspaceShapeSeeds(): string[] {
  const byShape = new Map<number, string>()
  for (let index = 0; byShape.size < WORKSPACE_SHAPE_COUNT && index < 1_000; index += 1) {
    const candidate = billingNonce(`billing-shape-${index}`)
    const shape = workspaceShapeOf(candidate)
    if (!byShape.has(shape)) byShape.set(shape, candidate)
  }
  return Array.from({ length: WORKSPACE_SHAPE_COUNT }, (_, shape) => byShape.get(shape)!)
}

const SAMPLE_PROBE_REQUESTS: ReadonlyArray<readonly [BillingSessionId, number, BillingProbeVariant, boolean, number]> = [
  ['g1', 1, 'chat+cc', true, 1], ['g1', 1, 'chat', true, 1], ['g1', 1, 'chat', false, 1], ['g1', 1, 'chat', false, 2],
  ['g2', 3, 'messages+cc', false, 1], ['x1', 6, 'responses+key', false, 2],
]

const SAMPLE_STRATEGIES: readonly ThinkingDiscoveryStrategy[] = [
  'chat-reasoning-effort-none', 'chat-reasoning-effort-minimal', 'chat-reasoning-effort-low',
  'reasoning-effort-none', 'reasoning-effort-minimal', 'reasoning-effort-low',
  'disable-thinking', 'enable-thinking-false', 'prefill', 'bare', 'bare-expanded',
]

const SAMPLE_PROTOCOLS: ReadonlyArray<readonly [string[], string]> = [
  [['anthropic-messages'], 'claude-sonnet-5'],
  [['anthropic-messages', 'openai-chat-completions'], 'claude-sonnet-5'],
  [['anthropic-messages', 'openai-chat-completions'], 'gpt-5'],
  [['openai-responses', 'openai-chat-completions'], 'gpt-5'],
  [['openai-chat-completions'], 'claude-sonnet-5'],
  [['openai-chat-completions'], 'gpt-5'],
  [[], 'gpt-5'],
]
