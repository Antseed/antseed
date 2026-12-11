import { randomInt } from 'node:crypto'
import { canonicalJsonStringify } from '@antseed/fingerprints'
import { isSafeProbe } from '@antseed/node/payments'
import type { AuditTaskLimiter } from '../../audit-concurrency.js'
import { costOfRequests, requestCountOf, type AuditCostSummaryV1, type PaidRequest } from '../../proxy-evidence.js'
import type { ResponseAuthReader } from '../../response-auth-reader.js'
import type { SellerClock } from '../shared/seller-clock.js'
import { sendSignedRequest, type SignedSellerRequestInput } from '../shared/signed-seller-request.js'
import {
  REFERENCE_ROUTE_AMBIGUOUS,
  REFERENCE_TIME_LIMIT_MS,
  CROWD_TIME_LIMIT_MS,
  fixedSequence,
  generateTokenizerProbe,
  type TokenizerReferenceAsk,
  type TokenizerSellerRequestV1,
} from '../tokens/tokenizer-precheck.js'
import { signedAsStored, signedFor, signedUsage } from '../tokens/signed-input.js'
import { asError, peerComparisonKey, untilAbortedOr } from '../../utils.js'

/**
 * The input overhead check: whether a seller bills input tokens of its own on top of what the buyer sent.
 *
 * The tokenizer pre-check compares differences (A + B minus A), so whatever a seller adds to every request cancels out
 * there: a seller that adds a hidden prompt of thousands of tokens to every call, and bills it, matches. This check
 * holds the seller's absolute signed input count, as the buyer bills it (fresh, cache reads and cache writes:
 * `signedResponseInputUsage`), to the reference's count of the same text. The rule's line is 1% of the reference's count
 * plus 160 tokens, on both sides (`withinLine`); a count above the reference's by more than that is over (`overLine`).
 * Chat templates and translation add a small fixed number of tokens, and tokenizer versions of one model differ by a
 * fraction of a percent, so an honest seller stays within the line on a long text.
 *
 * Inflated input is a DIFF (`method.ts`, finding `input-overhead`): the seller bills input the buyer never sent. Like
 * every DIFF, it is recorded on chain only when a second auditor's repeat of this check flags the seller too.
 *
 * Every seller is asked a long text of the run's own (`generateInputOverheadText`, at least `textChars` characters),
 * measured once on the reference, up to `sellerAsks` times. Short texts never decide it: a seller can bill them honestly
 * and add its own tokens only to long inputs, which are what buyers send, and on a short text the line leaves little
 * room for an honest chat template. A seller within the line on any ask is clean. One within it on no ask and over it on
 * at least one is held against the model's other sellers (`inputOverheadCrowd`), like the pre-check: another seller must
 * count within the line of the reference, and no larger group of two or more may agree on another count. Then it is
 * inflated; otherwise nothing is decided.
 *
 * A seller that only signs fewer tokens than the model counts, outside the line, is neither clean nor inflated: it does
 * not bill more than the buyer sent, so nothing is decided and the model's other sellers are not asked.
 */
export interface InputOverheadRule {
  id: string
  /**
   * The line: a signed count is within it when it is off the reference's, either way, by at most `percent` percent of
   * the reference's count plus `tokens`, and over it when it is above the reference's by more.
   */
  percent: number
  tokens: number
  /** The least length, in characters, of the long text every seller is asked. */
  textChars: number
  /** Times the reference is asked the long text; its counts must all be within the line of each other. */
  referenceAsks: number
  /** Times the seller is asked the long text; inflated only when no ask is within the line and one is over it. */
  sellerAsks: number
  /** Sellers that must sign one count off the reference's, within the line of each other, before they can outvote it. */
  outvoteSellers: number
  /** Other sellers of the model that must count within the line of the reference before a seller over it is inflated. */
  corroboratingSellers: number
  /** Reply limit of every request: the answer is not read. */
  maxTokens: number
}

/**
 * The rule (`input-overhead-v1`): a line of 1% of the reference's count plus 160 tokens, on both sides; a long text of
 * at least 20,000 characters (about 5,000 tokens, a line of about 210 tokens), asked twice of the reference and twice of
 * the seller; one other seller must back the reference, and two that agree on another count outvote it when they
 * outnumber the ones that back it.
 */
export const INPUT_OVERHEAD_RULE: InputOverheadRule = Object.freeze({
  id: 'input-overhead-v1',
  percent: 1,
  tokens: 160,
  textChars: 20_000,
  referenceAsks: 2,
  sellerAsks: 2,
  outvoteSellers: 2,
  corroboratingSellers: 1,
  maxTokens: 64,
})

const RULES: ReadonlyMap<string, InputOverheadRule> = new Map([INPUT_OVERHEAD_RULE].map((rule) => [rule.id, rule]))

/** The rule stored evidence was judged by; undefined for an id this CLI does not know. */
export function inputOverheadRuleById(id: string): InputOverheadRule | undefined {
  return RULES.get(id)
}

/**
 * Whether a signed count is over the line: above the reference's count by more than the rule's percent of it plus its
 * tokens. Integer arithmetic, so the line is exact.
 */
export function overLine(signed: number, reference: number, rule: InputOverheadRule = INPUT_OVERHEAD_RULE): boolean {
  return (signed - reference) * 100 > rule.percent * reference + rule.tokens * 100
}

/** Whether a count is within the line of the reference on both sides: what backs the reference, and what makes a group. */
export function withinLine(count: number, reference: number, rule: InputOverheadRule = INPUT_OVERHEAD_RULE): boolean {
  return Math.abs(count - reference) * 100 <= rule.percent * reference + rule.tokens * 100
}

/**
 * `clean`: within the line on some ask. `inflated`: within it on no ask and over it on at least one, with the model's
 * other sellers backing the reference. `inconclusive`: neither, because the reference or the seller gave no count, the
 * seller only signed fewer tokens than the model counts, or the crowd does not back the reference.
 */
export type InputOverheadOutcome = 'clean' | 'inflated' | 'inconclusive'

/** One ask of the reference for the long text. */
export interface InputOverheadReferenceAskV1 {
  inputTokens: number | null
  cachedInput: boolean
  cache?: Readonly<Record<string, number>>
  provider: string | null
}

/** The long text of one run and model, with the reference's count of it. */
export interface InputOverheadReferenceV1 {
  /** Where the reference was asked; null when it could not be asked at all. */
  upstream: unknown
  text: string
  asks: InputOverheadReferenceAskV1[]
  /** The route may serve several providers and none of the answers names one: the count is no one host's. */
  ambiguous?: true
  /** The reference's count of the text: the largest of its asks, when they all agree within the line. */
  count: number | null
  failure: string | null
}

/** Another seller of the model whose count of the long text is in the crowd's tally: the request it signed. */
export interface InputOverheadBackerV1 {
  peerId: string
  service: string
  request: TokenizerSellerRequestV1
}

/**
 * What the model's sellers signed for the long text in this run, next to the reference: asked when a seller is within
 * the line on no ask and over it on one, of the model's sellers the buyer would audit. No seller is named in `counts`.
 */
export interface InputOverheadCrowdV1 {
  /** Each seller's signed count, this seller's included, in ascending order; null where none could be read. */
  counts: Array<number | null>
  measured: number
  /** Of those, the ones within the line of the reference. */
  agree: number
  /** The largest group off the reference whose counts are within the line of its smallest. */
  largestGroup: number
  /** That group's smallest count; null when no seller is off the reference. */
  groupCount: number | null
  corroborated: boolean
  outvoted: boolean
  /** The requests this check sent to the model's other sellers, each with its tries and what they cost. */
  requests: PaidRequest[]
  /** Every seller counted in `agree`, with the request it signed. */
  backers: InputOverheadBackerV1[]
  /**
   * Every other seller measured off the reference, with the request it signed: its count can outvote the backers, so it
   * is held to its signed answer too. The audited seller's own count is its first ask (`InputOverheadV1.seller`).
   */
  others: InputOverheadBackerV1[]
}

/** A seller's input overhead check, as stored in its audit evidence. */
export interface InputOverheadV1 {
  rule: InputOverheadRule
  outcome: InputOverheadOutcome
  /** Why nothing was decided; null when clean or inflated. */
  reason: string | null
  /** The long text and the reference's count of it. */
  reference: InputOverheadReferenceV1
  /** The seller's asks of the long text, in order. */
  seller: TokenizerSellerRequestV1[]
  /** Set when the seller was within the line on no ask and over it on one: what the model's sellers signed. */
  crowd?: InputOverheadCrowdV1
  /** Set instead of `crowd` when the crowd was asked but ended without a tally: the requests already sent, which were paid. */
  crowdRequests?: PaidRequest[]
}

/**
 * The reference's count of the long text, or null with why there is none: every ask gave a count, from one provider,
 * and the counts are within the line of each other. The largest is the count, so a reference that counts a little
 * more on one ask never makes an honest seller look over.
 */
export function referenceCount(
  asks: readonly InputOverheadReferenceAskV1[],
  rule: InputOverheadRule = INPUT_OVERHEAD_RULE,
): { count: number | null; failure: string | null } {
  if (asks.length < rule.referenceAsks) return { count: null, failure: `the reference was asked ${asks.length} of ${rule.referenceAsks} times` }
  const counts = asks.map((ask) => ask.inputTokens)
  if (counts.some((count) => typeof count !== 'number' || count <= 0)) return { count: null, failure: 'the reference reported no input tokens' }
  const providers = [...new Set(asks.map((ask) => ask.provider))]
  if (providers.length !== 1) {
    return { count: null, failure: `the reference answered from more than one provider (${providers.map((provider) => provider ?? 'unnamed').join(', ')})` }
  }
  const [low, high] = [Math.min(...(counts as number[])), Math.max(...(counts as number[]))]
  return withinLine(high, low, rule)
    ? { count: high, failure: null }
    : { count: null, failure: `the reference did not agree with itself (${counts.join(', ')})` }
}

/** A random integer in [0, max). */
type RandomInt = (max: number) => number

const TEXT_OPENER = 'Below are my notes from the past weeks. Read them, then answer the question at the end.'
const TEXT_ASK = ' Question: how many notes are there? Reply with one number only.'

/**
 * A fresh long text for one run and model, written locally so it costs nothing and no seller has seen it: an opener,
 * the pre-check's probe sentences (`generateTokenizerProbe`) until it is at least `textChars` characters long, and a
 * short question. Every sentence is one the probe guard accepts.
 */
export function generateInputOverheadText(random: RandomInt = randomInt, rule: InputOverheadRule = INPUT_OVERHEAD_RULE): string {
  let notes = ''
  while (TEXT_OPENER.length + notes.length + TEXT_ASK.length < rule.textChars) notes += generateTokenizerProbe(random).b
  return `${TEXT_OPENER}${notes}${TEXT_ASK}`
}

/** Whether a stored long text is one the rule asks: long enough, and accepted whole by the probe guard. */
export function isInputOverheadText(text: unknown, rule: InputOverheadRule = INPUT_OVERHEAD_RULE): text is string {
  return typeof text === 'string' && text.length >= rule.textChars && isSafeProbe(` ${text}`)
}

/**
 * Writes the long text of one run and model and asks the reference its count, `referenceAsks` times. Never rejects: a
 * reference that cannot be asked, or does not answer within `timeLimitMs`, has no count, and every seller of the model
 * is then undecided.
 */
export async function measureInputOverheadReference(input: {
  ask: TokenizerReferenceAsk
  rule?: InputOverheadRule
  text?: string
  timeLimitMs?: number
}): Promise<InputOverheadReferenceV1> {
  const rule = input.rule ?? INPUT_OVERHEAD_RULE
  const text = input.text ?? generateInputOverheadText(randomInt, rule)
  const timeLimitMs = input.timeLimitMs ?? REFERENCE_TIME_LIMIT_MS
  const limit = AbortSignal.timeout(timeLimitMs)
  try {
    const asked = await untilAbortedOr(input.ask(Array.from({ length: rule.referenceAsks }, () => text), limit), limit, null)
    if (!asked) return { upstream: null, text, asks: [], count: null, failure: `the reference did not answer within ${timeLimitMs}ms` }
    const asks = asked.results.map((result): InputOverheadReferenceAskV1 => ({
      inputTokens: result.inputTokens,
      cachedInput: result.cachedInput === true,
      ...(result.cache && Object.keys(result.cache).length > 0 ? { cache: { ...result.cache } } : {}),
      provider: result.provider ?? null,
    }))
    const ambiguous = asked.oneProvider === false && asks.every((ask) => ask.provider === null)
    const judged = ambiguous ? { count: null, failure: REFERENCE_ROUTE_AMBIGUOUS } : referenceCount(asks, rule)
    const failed = asked.results.find((result) => result.failure)?.failure
    return {
      upstream: asked.upstream,
      text,
      asks,
      ...(ambiguous ? { ambiguous: true as const } : {}),
      count: judged.count,
      failure: judged.count === null ? (ambiguous ? judged.failure : failed ?? judged.failure) : null,
    }
  } catch (error) {
    return { upstream: null, text, asks: [], count: null, failure: `the reference could not be asked: ${asError(error).message}`.slice(0, 300) }
  }
}

/**
 * The check on the reference: the long-text counts of the model's sellers in one run, next to the reference's. Like
 * the pre-check's crowd (`tokenizerCrowd`): a seller over the line is inflated only when another seller counts within
 * the line of the reference, and not when a larger group of `outvoteSellers` or more agrees on another count.
 */
export function inputOverheadCrowd(
  counts: ReadonlyArray<number | null>,
  reference: number,
  rule: InputOverheadRule = INPUT_OVERHEAD_RULE,
  requests: PaidRequest[] = [],
  backers: InputOverheadBackerV1[] = [],
  others: InputOverheadBackerV1[] = [],
): InputOverheadCrowdV1 {
  const measured = counts.filter((count): count is number => typeof count === 'number').sort((left, right) => left - right)
  const off = measured.filter((count) => !withinLine(count, reference, rule))
  let largestGroup = 0
  let groupCount: number | null = null
  for (let start = 0, end = 0; start < off.length; start += 1) {
    end = Math.max(end, start)
    while (end < off.length && withinLine(off[end]!, off[start]!, rule)) end += 1
    if (end - start > largestGroup) [largestGroup, groupCount] = [end - start, off[start]!]
  }
  const agree = measured.length - off.length
  return {
    counts: [...measured, ...new Array<null>(counts.length - measured.length).fill(null)],
    measured: measured.length, agree, largestGroup, groupCount,
    corroborated: agree >= rule.corroboratingSellers,
    outvoted: largestGroup >= rule.outvoteSellers && largestGroup > agree,
    requests,
    backers,
    others,
  }
}

/** Why a seller over the line, and within it on no ask, is not inflated; null when the crowd backs the reference. */
export function inputOverheadCrowdObjection(
  crowd: InputOverheadCrowdV1 | undefined,
  reference: number | null,
  rule: InputOverheadRule = INPUT_OVERHEAD_RULE,
): string | null {
  if (!crowd) return 'the model\'s other sellers were not asked, so nothing backs the reference'
  if (crowd.outvoted) {
    return `${crowd.largestGroup} of the model's sellers sign about ${crowd.groupCount} input tokens for the long text where the reference counts ${reference} `
      + `and ${crowd.agree} sign the reference's count: the reference is not what they serve`
  }
  if (!crowd.corroborated) {
    return `no other seller of the model counted the long text within the line of the reference's ${reference} tokens in this run `
      + `(${crowd.measured} of ${crowd.counts.length} could be read, this one included), so nothing backs the reference`
  }
  return crowd.agree >= rule.corroboratingSellers ? null : 'the stored crowd does not back the reference'
}

/** The crowd's time ran out with a vote still out: nothing is decided. Carries the requests already paid. */
export class InputOverheadCrowdIncomplete extends Error {
  constructor(message: string, readonly requests: PaidRequest[]) {
    super(message)
  }
}

/**
 * What a seller's asks of the long text decide, in ask order (`judgeInputOverheadAsks`):
 * - `clean`: an ask was within the line on both sides;
 * - `over`: no ask was within the line and one was over it, so the model's other sellers decide (the crowd);
 * - `under`: every ask was under the line, which decides nothing;
 * - `unread`: an ask's signed count could not be read, which ends the check undecided;
 * - `ask-again`: none of these yet, and the rule asks the seller again.
 */
export type InputOverheadAskDecision = 'clean' | 'over' | 'under' | 'unread' | 'ask-again'

/**
 * The one rule for a seller's asks, for the run and for the validation of a stored record alike: the signed counts in
 * ask order (null: not readable) against the reference's count. `used` is how many of the asks the decision read; an
 * ask after them would be one the run never sends.
 */
export function judgeInputOverheadAsks(
  counts: ReadonlyArray<number | null>,
  reference: number,
  rule: InputOverheadRule = INPUT_OVERHEAD_RULE,
): { decision: InputOverheadAskDecision; used: number } {
  let over = false
  const asked = Math.min(counts.length, rule.sellerAsks)
  for (let index = 0; index < asked; index += 1) {
    const count = counts[index]!
    if (count === null) return { decision: 'unread', used: index + 1 }
    // Clean only within the line on both sides: an ask far under the model's count clears nothing.
    if (withinLine(count, reference, rule)) return { decision: 'clean', used: index + 1 }
    if (overLine(count, reference, rule)) over = true
  }
  if (asked < rule.sellerAsks) return { decision: 'ask-again', used: asked }
  // Within the line on no ask. A seller that only signed fewer tokens than the model counts bills no input of its own.
  return { decision: over ? 'over' : 'under', used: asked }
}

/** What a request to a seller needs. */
type SellerAskInput = Omit<SignedSellerRequestInput, 'onSend'>

/**
 * One seller's check: the long text asked until an ask is within the line or cannot be read, `sellerAsks` times at
 * most; then, when no ask was within the line and one was over it, the crowd. Never rejects.
 */
export async function runInputOverhead(input: SellerAskInput & {
  /** The run's long text with the reference's count. */
  reference: () => Promise<InputOverheadReferenceV1>
  rule?: InputOverheadRule
  /** What the model's sellers sign for the long text, this seller's own first count included. */
  crowd?: (own: TokenizerSellerRequestV1, reference: InputOverheadReferenceV1) => Promise<InputOverheadCrowdV1>
  /** Told of each long-text ask of the seller once it is answered: its count is the seller's vote for others. */
  onAsked?: (request: TokenizerSellerRequestV1) => void
}): Promise<InputOverheadV1> {
  const rule = input.rule ?? INPUT_OVERHEAD_RULE
  const stop = input.clock?.signal ?? input.signal
  const sellerInput: SellerAskInput = { ...input, ...(stop ? { signal: stop } : {}) }
  const seller: TokenizerSellerRequestV1[] = []
  const reference = await input.reference()
  const done = (outcome: InputOverheadOutcome, reason: string | null): InputOverheadV1 => ({ rule, outcome, reason, reference, seller })
  const count = reference.count
  if (count === null) return done('inconclusive', `no reference to compare with: ${reference.failure ?? 'the reference gave no count'}`)
  let judged = judgeInputOverheadAsks([], count, rule)
  while (judged.decision === 'ask-again') {
    const request = await askSeller(sellerInput, rule, reference.text)
    seller.push(request)
    if (request.signedInputTokens !== null) input.onAsked?.(request)
    judged = judgeInputOverheadAsks(seller.map((asked) => asked.signedInputTokens), count, rule)
  }
  if (judged.decision === 'unread') {
    const unread = seller[seller.length - 1]!
    return done('inconclusive', `the seller's signed input tokens could not be read: ${unread.failureReason ?? 'no signed usage'}`)
  }
  if (judged.decision === 'clean') return done('clean', null)
  if (judged.decision === 'under') return done('inconclusive', 'the seller signed fewer input tokens than the model counts, outside the line')
  // Over the line on an ask, within it on none. The reference may still be the one that is off: the model's other sellers say.
  let crowd: InputOverheadCrowdV1 | undefined
  let unfinished: { reason: string; requests: PaidRequest[] } | null = null
  try {
    // The crowd runs on its own time limit; waiting for other sellers is no time of this seller's audit.
    const ask = input.crowd
    if (ask) {
      const wait = (): Promise<InputOverheadCrowdV1> => ask(seller[0]!, reference)
      crowd = await (input.clock?.offClock ? input.clock.offClock(wait) : wait())
    }
  } catch (error) {
    unfinished = { reason: asError(error).message, requests: error instanceof InputOverheadCrowdIncomplete ? error.requests : [] }
  }
  const paid = crowd?.requests ?? unfinished?.requests ?? []
  const ended = (reason: string): InputOverheadV1 => ({ ...done('inconclusive', reason), ...(paid.length > 0 ? { crowdRequests: paid } : {}) })
  if (stop?.aborted) return ended('the audit was stopped while the model\'s other sellers were asked')
  if (unfinished) return ended(unfinished.reason)
  const objection = inputOverheadCrowdObjection(crowd, count, rule)
  return { ...done(objection === null ? 'inflated' : 'inconclusive', objection), ...(crowd ? { crowd } : {}) }
}

/** One request of the long text (`sendSignedRequest`): enough only when the signed response reports its input tokens. */
async function askSeller(
  input: SellerAskInput,
  rule: InputOverheadRule,
  content: string,
  onRecord?: (record: TokenizerSellerRequestV1) => void,
  /** Called each time a try leaves the limiter for the seller. */
  onSend?: () => void,
): Promise<TokenizerSellerRequestV1> {
  const record: TokenizerSellerRequestV1 = {
    requestIds: [], statusCode: null, signedInputTokens: null, cachedInput: false, attemptCosts: [], responseAuth: null, failureReason: null,
  }
  onRecord?.(record)
  const body = new TextEncoder().encode(JSON.stringify({ model: input.service, messages: [{ role: 'user', content }], max_tokens: rule.maxTokens, stream: false }))
  return sendSignedRequest({ ...input, ...(onSend ? { onSend } : {}) }, body, record, {
    reset: (request) => {
      request.signedInputTokens = null
      request.cachedInput = false
      delete request.cache
    },
    inspect: (request) => {
      const usage = signedUsage(request)
      request.signedInputTokens = usage.inputTokens
      request.cachedInput = usage.cachedInput
      if (usage.cachedInput) request.cache = { ...usage.cache }
      return usage.inputTokens === null ? 'the response the seller signed reports no input tokens' : null
    },
  })
}

/** A seller this check asks. */
export interface InputOverheadSeller {
  peerId: string
  service: string
  serviceAliases?: readonly string[]
}

/** The input overhead check of one model's sellers in one run (`createInputOverheadScreen`). */
export interface InputOverheadScreen<Settings> {
  /** The run's long text with the reference's count, measured once: what an audit waits for before the seller's clock starts. */
  ready: (settings: Settings) => Promise<InputOverheadReferenceV1>
  /** One seller's check; never rejects. */
  check: (seller: InputOverheadSeller, settings: Settings, clock?: SellerClock) => Promise<InputOverheadV1>
}

/**
 * The input overhead check of one model's sellers in one run. The long text is written and measured on the reference
 * once (`ready`, which an audit awaits before the seller's clock starts), and every seller of the run is asked that one
 * text. A seller's own first long-text count is its vote in another seller's crowd; a seller without one is asked the
 * long text once for the crowd, and that vote is kept for the next crowd. The crowd runs on its own time
 * (`crowdTimeLimitMs`).
 */
export function createInputOverheadScreen<Settings>(input: {
  /** The model's sellers the buyer would audit in this run. One entry per peer. */
  sellers: readonly InputOverheadSeller[]
  reference: (settings: Settings) => Promise<InputOverheadReferenceV1>
  proxyBaseUrl: string
  responseAuthReader: ResponseAuthReader
  limiter: AuditTaskLimiter
  rule?: InputOverheadRule
  requestTimeoutMs?: number
  fetchFn?: typeof fetch
  crowdTimeLimitMs?: number
  /** Told once when a seller over the line is not inflated because the model's sellers do not back the reference. */
  onUnbacked?: (crowd: InputOverheadCrowdV1, reference: number) => void
}): InputOverheadScreen<Settings> {
  const rule = input.rule ?? INPUT_OVERHEAD_RULE
  const key = (seller: Pick<InputOverheadSeller, 'peerId'>): string => peerComparisonKey(seller.peerId)
  const peers = new Map<string, InputOverheadSeller>()
  for (const seller of input.sellers) if (!peers.has(key(seller))) peers.set(key(seller), seller)
  let reference: Promise<InputOverheadReferenceV1> | null = null
  const ready = (settings: Settings): Promise<InputOverheadReferenceV1> => (reference ??= input.reference(settings))
  type Vote = { seller: InputOverheadSeller; request: TokenizerSellerRequestV1 | null }
  // Each peer's long-text count, measured or in flight: its own check's first ask, or one sent for another's crowd.
  const votes = new Map<string, Promise<Vote>>()
  const measuredVote = (vote: Vote | null): boolean => vote?.request?.signedInputTokens != null
  let told = false
  const askInput = (seller: InputOverheadSeller, stop: { signal?: AbortSignal; clock?: SellerClock }): SellerAskInput => ({
    proxyBaseUrl: input.proxyBaseUrl, peerId: seller.peerId, service: seller.service, serviceAliases: seller.serviceAliases,
    responseAuthReader: input.responseAuthReader, limiter: input.limiter, requestTimeoutMs: input.requestTimeoutMs, fetchFn: input.fetchFn,
    ...(stop.signal ? { signal: stop.signal } : {}),
    ...(stop.clock ? { clock: stop.clock } : {}),
  })
  return {
    ready,
    async check(seller, settings, clock) {
      if (!peers.has(key(seller))) peers.set(key(seller), seller)
      const own = clock ? { clock, signal: clock.signal } : {}
      const crowd = async (ownRequest: TokenizerSellerRequestV1, measured: InputOverheadReferenceV1): Promise<InputOverheadCrowdV1> => {
        const timeLimitMs = input.crowdTimeLimitMs ?? CROWD_TIME_LIMIT_MS
        const limit = AbortSignal.any([AbortSignal.timeout(timeLimitMs), ...(clock ? [clock.signal] : [])])
        const requests: PaidRequest[] = []
        let pending = false
        const inTime = async (vote: Promise<Vote>): Promise<Vote | null> => {
          const answer = await untilAbortedOr(vote, limit, null)
          if (answer === null) pending = true
          return answer
        }
        const askAfresh = async (peer: string, other: InputOverheadSeller): Promise<Vote> => {
          // The record fills as tries leave and answers come back: a request the crowd's time cuts off is still counted,
          // but only the tries that left the limiter: one still waiting for a slot is never sent.
          let sent: TokenizerSellerRequestV1 | null = null
          let dispatched = 0
          const asked = askSeller(
            askInput({ ...other, serviceAliases: other.serviceAliases ?? seller.serviceAliases }, { signal: limit }),
            rule,
            measured.text,
            (request) => { sent = request },
            () => { dispatched += 1 },
          ).then((request) => ({ seller: other, request }), () => ({ seller: other, request: null }))
          votes.set(peer, asked)
          void asked.then((vote) => { if (!measuredVote(vote) && votes.get(peer) === asked) votes.delete(peer) })
          const vote = await inTime(asked)
          const request = sent as TokenizerSellerRequestV1 | null
          if (request && dispatched > 0) requests.push({ requestCount: dispatched, attemptCosts: [...request.attemptCosts] })
          return vote ?? { seller: other, request: null }
        }
        const collected = await Promise.all([...peers].map(async ([peer, other]): Promise<Vote> => {
          if (peer === key(seller)) return { seller, request: ownRequest }
          const known = votes.get(peer)
          if (!known) return askAfresh(peer, other)
          const vote = await inTime(known)
          if (vote === null) return { seller: other, request: null }
          return measuredVote(vote) ? vote : askAfresh(peer, other)
        }))
        if (pending) {
          throw new InputOverheadCrowdIncomplete(`not every other seller of the model answered within ${timeLimitMs}ms, `
            + 'and the ones that did not could outvote the reference', requests)
        }
        const count = measured.count!
        // Every other seller's measured vote, with its signed request: within the line it backs the reference, off it
        // it may outvote the reference. The audited seller's own vote is its first ask, stored with the record.
        const voters = collected.filter((vote) => key(vote.seller) !== key(seller) && measuredVote(vote))
        const stored = (vote: Vote): InputOverheadBackerV1 => ({ peerId: vote.seller.peerId, service: vote.seller.service, request: vote.request! })
        const backers = voters.filter((vote) => withinLine(vote.request!.signedInputTokens!, count, rule)).map(stored)
        const others = voters.filter((vote) => !withinLine(vote.request!.signedInputTokens!, count, rule)).map(stored)
        return inputOverheadCrowd(collected.map((vote) => vote.request?.signedInputTokens ?? null), count, rule, requests, backers, others)
      }
      const record = await runInputOverhead({
        ...askInput(seller, own),
        rule,
        reference: () => ready(settings),
        crowd,
        // This seller's first long-text count is its vote for the others, unless one is known already.
        onAsked: (request) => {
          if (!votes.has(key(seller))) votes.set(key(seller), Promise.resolve({ seller, request }))
        },
      })
      if (record.crowd && record.outcome !== 'inflated' && !told) {
        told = true
        input.onUnbacked?.(record.crowd, record.reference.count!)
      }
      return record
    },
  }
}

// ── reading a record ─────────────────────────────────────────────────────────────────────────────

/** Every request the check paid for, in order: the seller's, then those it sent to the model's other sellers. */
export function inputOverheadPaidRequests(record: InputOverheadV1): PaidRequest[] {
  return [
    ...record.seller.map((request) => ({ requestCount: request.requestIds.length, attemptCosts: request.attemptCosts })),
    ...(record.crowd?.requests ?? record.crowdRequests ?? []),
  ]
}

export function inputOverheadRequestCount(record: InputOverheadV1): number {
  return requestCountOf(inputOverheadPaidRequests(record))
}

export function inputOverheadCost(record: InputOverheadV1): AuditCostSummaryV1 {
  return costOfRequests(inputOverheadPaidRequests(record))
}

/** The check as an audit's summary carries it. Inflated input has its numbers, so the reports need not open the evidence. */
export interface InputOverheadSummary {
  rule: string
  outcome: InputOverheadOutcome
  /** The least input the seller signed for the long text over its asks that were over the line. Set when inflated. */
  signedTokens?: number
  /** The reference's count of it. Set when inflated. */
  referenceTokens?: number
  /** What the seller signed above the reference's count, in tokens and in tenths of a percent of it. Set when inflated. */
  excessTokens?: number
  excessPercent?: number
}

export function summarizeInputOverhead(record: InputOverheadV1): InputOverheadSummary {
  const reference = record.reference.count
  // Only the asks over the line: an ask under the model's count is no measure of what the seller adds.
  const over = reference === null ? [] : overAsks(record, reference)
  if (record.outcome !== 'inflated' || reference === null || over.length === 0) return { rule: record.rule.id, outcome: record.outcome }
  const signed = Math.min(...over)
  const excess = signed - reference
  return {
    rule: record.rule.id,
    outcome: record.outcome,
    signedTokens: signed,
    referenceTokens: reference,
    excessTokens: excess,
    excessPercent: Math.floor((excess * 1000) / reference) / 10,
  }
}

/** Inflated input in plain words, from a summary, for the run log and the model report. */
export function describeInputOverheadSummary(summary: InputOverheadSummary): string {
  return summary.signedTokens !== undefined && summary.referenceTokens !== undefined
    ? `inflated input: signed ${summary.signedTokens} input tokens where the model counts ${summary.referenceTokens} `
      + `(${summary.excessTokens} more, +${summary.excessPercent}%)`
    : 'inflated input: it bills more input tokens than the model counts'
}

/** The seller's signed counts of a record that are over the line of the reference's count, in ask order. */
function overAsks(record: InputOverheadV1, reference: number): number[] {
  return record.seller.flatMap((request) => (
    request.signedInputTokens !== null && overLine(request.signedInputTokens, reference, record.rule) ? [request.signedInputTokens] : []
  ))
}

/** Inflated input in plain words, from the record, with the rule and the crowd. */
export function describeInputOverhead(record: InputOverheadV1): string {
  const summary = summarizeInputOverhead(record)
  const over = record.reference.count === null ? 0 : overAsks(record, record.reference.count).length
  const asks = over === record.seller.length
    ? `on each of ${record.seller.length} asks`
    : `on ${over} of ${record.seller.length} asks (none within the line)`
  const crowd = record.crowd ? `, while ${record.crowd.agree} of the model's other sellers counted within the line` : ''
  return `input overhead check (${record.rule.id}): ${describeInputOverheadSummary(summary)} ${asks}, `
    + `over the line of ${record.rule.percent}% plus ${record.rule.tokens} tokens${crowd}`
}

// ── validation ───────────────────────────────────────────────────────────────────────────────────

/**
 * Checks that a stored record follows from what it stores: the rule is one this CLI knows; the long text is one the
 * rule asks, and the reference's count follows from its asks; every seller count is the one the seller signed under a
 * verified ResponseAuth for the long text alone; the seller was asked as the run asks; the crowd's tallies and backers
 * hold; and the outcome is the rule's. Throws otherwise. It does not verify the signatures again.
 */
export function validateInputOverhead(record: InputOverheadV1, context: { auditedPeerId?: string }): void {
  const rule = inputOverheadRuleById(record.rule?.id)
  if (!rule || canonicalJsonStringify(rule) !== canonicalJsonStringify(record.rule)) throw new Error('input overhead check uses an unknown rule')
  const fail = (outcome: InputOverheadOutcome): void => {
    if (record.outcome !== outcome) throw new Error(`input overhead check outcome ${record.outcome} does not follow from its asks (${outcome})`)
  }
  const reference = record.reference
  if (!reference || typeof reference !== 'object') throw new Error('input overhead check has no long text')
  if (!isInputOverheadText(reference.text, rule)) throw new Error('input overhead check asks a text the rule does not')
  const count = reference.ambiguous === true ? null : referenceCount(reference.asks, rule).count
  if (count !== reference.count) throw new Error('input overhead check: the reference\'s count does not follow from its asks')
  if (record.seller.length > rule.sellerAsks) throw new Error('input overhead check asked the seller more often than the rule allows')
  const requestIds = record.seller.flatMap((request) => request.requestIds)
  if (new Set(requestIds).size !== requestIds.length) throw new Error('input overhead check counts one request more than once')
  if (count === null && record.seller.length > 0) throw new Error('input overhead check asked the seller without a reference')
  for (const request of record.seller) {
    const usage = signedUsage(request)
    if (!signedAsStored(request, usage)) throw new Error('input overhead check: the seller\'s input tokens are not the ones in its signed responses')
    if (!signedFor(request, reference.text, usage)) throw new Error('input overhead check: the seller\'s signed request is not the long text')
  }
  // The run's own rule (`judgeInputOverheadAsks`) on the stored counts: it must have read every ask, and need no more.
  const judged = count === null ? null : judgeInputOverheadAsks(record.seller.map((request) => request.signedInputTokens), count, rule)
  if (judged && judged.used < record.seller.length) throw new Error('input overhead check asked the seller after the check had ended')
  if (judged?.decision === 'ask-again') throw new Error('input overhead check asked the seller fewer times than the rule asks')
  let outcome: InputOverheadOutcome = judged?.decision === 'clean' ? 'clean' : 'inconclusive'
  // Within the line on no ask and over it on one: only then is the crowd asked.
  const needsCrowd = judged?.decision === 'over'
  if (record.crowdRequests && (record.crowd || !needsCrowd || record.outcome !== 'inconclusive')) {
    throw new Error('input overhead check stores the requests of a crowd it does not leave undecided')
  }
  if (record.crowd) {
    if (!needsCrowd) throw new Error('input overhead check stores a crowd for a seller that was not over the line, or was within it on an ask')
    const crowd = record.crowd
    if (!Array.isArray(crowd.counts) || !Array.isArray(crowd.backers) || !Array.isArray(crowd.others) || !Array.isArray(crowd.requests)) {
      throw new Error('input overhead check crowd is not well formed')
    }
    const tallied = inputOverheadCrowd(crowd.counts, count!, rule, crowd.requests, crowd.backers, crowd.others)
    if (canonicalJsonStringify(tallied) !== canonicalJsonStringify(crowd)) throw new Error('input overhead check crowd does not follow from its counts')
    if (!crowd.counts.includes(record.seller[0]!.signedInputTokens)) throw new Error('input overhead check crowd leaves out the seller\'s own count')
    validateVoters(crowd, record.seller[0]!.signedInputTokens!, reference.text, count!, rule, new Set(requestIds), context.auditedPeerId)
  }
  if (needsCrowd) outcome = inputOverheadCrowdObjection(record.crowd, count, rule) === null ? 'inflated' : 'inconclusive'
  fail(outcome)
}

/**
 * The crowd's votes against its tallies: every measured count is the audited seller's own first ask, a backer's or
 * another seller's off the reference, each of them another peer's own signed request for the long text, within the line
 * for a backer and off it for the others. A count no signed request stands behind is refused: it could outvote the backers.
 */
function validateVoters(
  crowd: InputOverheadCrowdV1,
  own: number,
  text: string,
  count: number,
  rule: InputOverheadRule,
  requestIds: Set<string>,
  auditedPeerId: string | undefined,
): void {
  if (crowd.backers.length !== crowd.agree) throw new Error(`input overhead check crowd counts ${crowd.agree} seller(s) within the line but holds the signed answers of ${crowd.backers.length}`)
  // The audited seller's own count is off the line (it is over it), so every other count off it is another seller's.
  const off = crowd.measured - crowd.agree - 1
  if (crowd.others.length !== off) throw new Error(`input overhead check crowd counts ${off} other seller(s) off the line but holds the signed answers of ${crowd.others.length}`)
  const peers = new Set(auditedPeerId ? [peerComparisonKey(auditedPeerId)] : [])
  const verified: number[] = [own]
  const check = (voter: InputOverheadBackerV1, where: string, within: boolean): void => {
    if (!voter || typeof voter.peerId !== 'string' || peers.has(peerComparisonKey(voter.peerId))) throw new Error(`${where} is the audited seller or another seller of the crowd`)
    peers.add(peerComparisonKey(voter.peerId))
    const request = voter.request
    if (!request || !Array.isArray(request.requestIds)) throw new Error(`${where} stores no request`)
    const usage = signedUsage(request)
    if (!signedAsStored(request, usage)) throw new Error(`${where}: its input tokens are not the ones in its signed responses`)
    if (!signedFor(request, text, usage)) throw new Error(`${where}: its signed request is not the long text`)
    const signer = request.responseAuth?.record?.sellerPeerId
    if (typeof signer !== 'string' || peerComparisonKey(signer) !== peerComparisonKey(voter.peerId)) throw new Error(`${where}: its response is not signed by it`)
    for (const id of request.requestIds) {
      if (requestIds.has(id)) throw new Error(`${where}: counts a request more than once`)
      requestIds.add(id)
    }
    if (request.signedInputTokens === null) throw new Error(`${where} has no signed count`)
    if (withinLine(request.signedInputTokens, count, rule) !== within) {
      throw new Error(within ? `${where} does not count within the line of the reference` : `${where} counts within the line of the reference`)
    }
    verified.push(request.signedInputTokens)
  }
  for (const [index, backer] of crowd.backers.entries()) check(backer, `input overhead check backing seller ${index + 1}`, true)
  for (const [index, other] of crowd.others.entries()) check(other, `input overhead check crowd seller ${index + 1} off the reference`, false)
  // Every measured count, and no other, is one a signed request stands behind.
  verified.sort((left, right) => left - right)
  const measured = crowd.counts.filter((value): value is number => value !== null)
  if (canonicalJsonStringify(verified) !== canonicalJsonStringify(measured)) {
    throw new Error('input overhead check crowd counts are not the ones its sellers signed')
  }
}

/** Whether a stored value has the record's shape. */
export function isInputOverheadRecord(value: unknown): value is InputOverheadV1 {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<InputOverheadV1>
  return typeof record.rule?.id === 'string' && typeof record.outcome === 'string' && typeof record.reference === 'object'
    && record.reference !== null && Array.isArray(record.seller)
}

// ── rules fingerprint ────────────────────────────────────────────────────────────────────────────

/**
 * The check's block of the rules fingerprint (`RecordCheck.fingerprint`): its rule, a long text written from a fixed
 * sequence, and what the line on both sides, the reference's count and the crowd give for fixed inputs.
 */
export function inputOverheadFingerprint(): Record<string, unknown> {
  return {
    rule: INPUT_OVERHEAD_RULE,
    text: generateInputOverheadText(fixedSequence(1)),
    // Signed count, reference count: around the line on both sides, on a short text and on a long one.
    overLine: SAMPLE_LINES.map(([signed, reference]) => overLine(signed, reference)),
    withinLine: SAMPLE_LINES.map(([signed, reference]) => withinLine(signed, reference)),
    referenceCounts: SAMPLE_REFERENCE_ASKS.map((asks) => referenceCount(asks).count),
    // What signed counts in ask order decide against a reference of 5,000 (`judgeInputOverheadAsks`).
    judged: SAMPLE_ASK_SEQUENCES.map((counts) => {
      const judged = judgeInputOverheadAsks(counts, 5_000)
      return [judged.decision, judged.used]
    }),
    crowds: SAMPLE_CROWDS.map((counts) => {
      const crowd = inputOverheadCrowd(counts, 5_000)
      return [crowd.corroborated, crowd.outvoted, inputOverheadCrowdObjection(crowd, 5_000) === null]
    }),
  }
}

const SAMPLE_ASK_SEQUENCES: ReadonlyArray<ReadonlyArray<number | null>> = [
  [5_100], [11_501, 5_000], [11_501, 3_775], [3_775, 11_501], [3_775, 3_775], [11_501, null], [4_789, 4_790], [11_501],
]

const SAMPLE_LINES: ReadonlyArray<readonly [number, number]> = [
  [5_000, 5_000], [5_125, 5_000], [5_210, 5_000], [5_211, 5_000], [4_790, 5_000], [4_789, 5_000], [11_501, 5_000], [3_775, 5_000],
  [206, 46], [207, 46], [310, 149], [311, 149], [1, 149],
]

const sampleAsk = (inputTokens: number | null, provider: string | null = 'Provider-A'): InputOverheadReferenceAskV1 => ({ inputTokens, cachedInput: false, provider })
const SAMPLE_REFERENCE_ASKS: ReadonlyArray<InputOverheadReferenceAskV1[]> = [
  [sampleAsk(5_000), sampleAsk(5_000)],
  [sampleAsk(5_000), sampleAsk(5_040)],
  [sampleAsk(5_000), sampleAsk(5_300)],
  [sampleAsk(5_000), sampleAsk(null)],
  [sampleAsk(5_000)],
  [sampleAsk(5_000), sampleAsk(5_000, 'Provider-B')],
]

/** Counts of the long text by the model's sellers, against a reference of 5,000: the first of each is the audited seller's. */
const SAMPLE_CROWDS: ReadonlyArray<Array<number | null>> = [
  [11_501, 5_010],
  [11_501],
  [11_501, null],
  [11_501, 11_501, 5_000],
  [11_501, 6_400, 6_410, 5_000],
  [11_501, 6_400, 6_410, 5_000, 4_990],
]
