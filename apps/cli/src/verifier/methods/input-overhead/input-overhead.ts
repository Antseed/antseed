import { createHash, randomInt } from 'node:crypto'
import { canonicalJsonStringify } from '@antseed/fingerprints'
import { isSafeProbe } from '@antseed/node/payments'
import type { AuditTaskLimiter } from '../../audit-concurrency.js'
import { costOfRequests, paidDispatchedRequests, requestCountOf, type AuditCostSummaryV1, type PaidRequest } from '../../proxy-evidence.js'
import type { ResponseAuthReader } from '../../response-auth-reader.js'
import {
  addPeerOffer,
  isReplayWitnessService,
  replayWitnessAliases,
  replayWitnessPeers,
  screenSettingsKey,
  type ReplayAuditedModel,
} from '../shared/audited-model.js'
import { createCrowdDeadline, createCrowdVoteCache, resolveReplayWitnessVote, witnessVoteKey } from '../shared/crowd-votes.js'
import { paidRequest, signedFreeAllowance } from '../shared/signed-free-allowance.js'
import { runOffClock, type SellerClock } from '../shared/seller-clock.js'
import { sellerAskInput, type SignedSellerRequestInput } from '../shared/signed-seller-request.js'
import { crowdCouldBeOutvoted, overTokenLine, tallyCrowdVotes, withinTokenLine } from '../shared/token-tolerance.js'
import {
  REFERENCE_ROUTE_AMBIGUOUS,
  REFERENCE_TIME_LIMIT_MS,
  CROWD_TIME_LIMIT_MS,
  fixedSequence,
  type TokenizerReferenceAsk,
  type TokenizerSellerRequestV1,
} from '../tokens/tokenizer-precheck.js'
import { askSignedInput, checkSignedInput } from '../tokens/signed-input.js'
import { ORDINARY_DOCUMENT_SHAPES, ordinaryDocumentShape, writeOrdinaryDocument } from '../shared/ordinary-text.js'
import {
  REFERENCE_MULTIPLE_PROVIDERS,
  createProviderLabelSanitizer,
  sanitizeFailedReference,
  sanitizeReferenceError,
  sanitizeReferenceFailure,
  sanitizeSellerRequest,
  sanitizeThrownCategory,
  type FailureDebugDetail,
} from '../shared/stored-failure.js'
import { peerComparisonKey, untilAbortedOr } from '../../utils.js'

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
 * room for an honest chat template. A seller within the line on an ask, and one within it on no ask and over it on at
 * least one, are both held against the model's other sellers (`inputOverheadCrowd`), like the pre-check: another seller
 * must count within the line of the reference, and no larger group of two or more may agree on another count. Then the
 * first is clean and the second inflated; otherwise nothing is decided. A seller within the line is held only to the
 * others, so it never backs itself, and a clean result rests on the model's other sellers as well as on the reference.
 * The model's only seller has nobody to ask: within the line, it is clean on its own count.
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
  return overTokenLine(signed, reference, rule)
}

/** Whether a count is within the line of the reference on both sides: what backs the reference, and what makes a group. */
export function withinLine(count: number, reference: number, rule: InputOverheadRule = INPUT_OVERHEAD_RULE): boolean {
  return withinTokenLine(count, reference, rule)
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
  provider: string | null
}

/** The long text of one run and model, with the reference's count of it. */
export interface InputOverheadReferenceV1 {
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
 * What the model's sellers signed for the long text in this run, next to the reference, of the model's sellers the buyer
 * would audit: asked when a seller is within the line on no ask and over it on one (its own count included), and when a
 * seller is within it on an ask while the model has other sellers (its own count left out). No seller is named in `counts`.
 */
export interface InputOverheadCrowdV1 {
  /**
   * Each seller's signed count, in ascending order; null where none could be read. This seller's own is included when it
   * was over the line, and left out when it was within it.
   */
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
   * is held to its signed answer too. The audited seller's own count, when held, is its smallest over-line ask
   * (`auditedOverLineAsk` of `InputOverheadV1.seller`).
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
  /**
   * What the model's sellers signed: set when the seller was within the line on no ask and over it on one, and when it was
   * within the line on an ask while the model has other sellers.
   */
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
    return { count: null, failure: REFERENCE_MULTIPLE_PROVIDERS }
  }
  const [low, high] = [Math.min(...(counts as number[])), Math.max(...(counts as number[]))]
  return withinLine(high, low, rule)
    ? { count: high, failure: null }
    : { count: null, failure: `the reference did not agree with itself (${counts.join(', ')})` }
}

/** A random integer in [0, max). */
type RandomInt = (max: number) => number

/**
 * A fresh long text for one run and model, written locally so it costs nothing and no seller has seen it: an ordinary
 * document of four to six sections, each of a different shape (notes, a memo, a log, a table, a narrative, a checklist,
 * a thread, an inventory sheet, a run schedule, configuration entries, a shipping manifest, a ledger), whose lines vary
 * in layout within each section, with its target length drawn from `textChars` to 1.5 times `textChars` characters,
 * split unevenly over the sections, and a varied closing (`writeOrdinaryDocument`). No opening, closing, line or line
 * layout is fixed text a seller could match to tell the check apart from a buyer's request. A local generator can in
 * principle still be learned; the backstop is the crowd and a second, independent auditor. Every line is one the probe
 * guard accepts.
 */
export function generateInputOverheadText(random: RandomInt = randomInt, rule: InputOverheadRule = INPUT_OVERHEAD_RULE): string {
  return writeOrdinaryDocument(random, rule.textChars)
}

/**
 * Whether a stored long text is one the rule asks: long enough, and every line of it non-empty and accepted by the
 * probe guard. A text of one line, as earlier runs wrote, is one such line.
 */
export function isInputOverheadText(text: unknown, rule: InputOverheadRule = INPUT_OVERHEAD_RULE): text is string {
  if (typeof text !== 'string' || text.length < rule.textChars) return false
  return text.split('\n').every((line) => line.length > 0 && isSafeProbe(` ${line}`))
}

function sanitizeInputOverheadReference(reference: InputOverheadReferenceV1): InputOverheadReferenceV1 {
  const sanitizeProvider = createProviderLabelSanitizer()
  const asks = reference.asks.map((ask): InputOverheadReferenceAskV1 => {
    const safe = sanitizeProvider(ask.provider)
    const hasCache = Object.hasOwn(ask, 'cache')
    return !hasCache && safe === ask.provider
      ? ask
      : { inputTokens: ask.inputTokens, cachedInput: ask.cachedInput === true, provider: safe }
  })
  const hasUpstream = Object.hasOwn(reference, 'upstream')
  const changed = hasUpstream || asks.some((ask, index) => ask !== reference.asks[index])
  if (!changed) return reference
  const { upstream: _upstream, ...rest } = reference as InputOverheadReferenceV1 & { upstream?: unknown }
  return { ...rest, asks }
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
  /** Receives local route provenance for run-side diagnostics only; never stored in evidence. */
  onUpstream?: (upstream: unknown) => void
  /** Receives safe failure categories / HTTP statuses for default warnings. */
  onFailure?: (summary: string) => void
  /** Receives structured failure diagnostics for debug logging only; never stored in evidence. */
  onDebugFailure?: (detail: FailureDebugDetail) => void
}): Promise<InputOverheadReferenceV1> {
  const rule = input.rule ?? INPUT_OVERHEAD_RULE
  const text = input.text ?? generateInputOverheadText(randomInt, rule)
  const timeLimitMs = input.timeLimitMs ?? REFERENCE_TIME_LIMIT_MS
  const limit = AbortSignal.timeout(timeLimitMs)
  const finish = (reference: InputOverheadReferenceV1, upstream: unknown): InputOverheadReferenceV1 => {
    input.onUpstream?.(upstream)
    return reference
  }
  try {
    // The deadline goes to the asks too, so a request still queued for the reference is dropped rather than sent late.
    const contents = Array.from({ length: rule.referenceAsks }, () => text)
    const asked = await untilAbortedOr(input.ask(contents, limit), limit, null)
    if (!asked) return finish({ text, asks: [], count: null, failure: `the reference did not answer within ${timeLimitMs}ms` }, null)
    const sanitizeProvider = createProviderLabelSanitizer()
    const asks = asked.results.map((result): InputOverheadReferenceAskV1 => ({
      inputTokens: result.inputTokens,
      cachedInput: result.cachedInput === true,
      provider: sanitizeProvider(result.provider),
    }))
    const ambiguous = asked.oneProvider === false && asks.every((ask) => ask.provider === null)
    const judged = ambiguous ? { count: null, failure: REFERENCE_ROUTE_AMBIGUOUS } : referenceCount(asks, rule)
    const rawFailed = judged.count === null && !ambiguous ? asked.results.find((result) => result.failure)?.failure ?? null : null
    const failed = rawFailed !== null
      ? sanitizeReferenceFailure(rawFailed, { onFailure: input.onFailure, onDebugFailure: input.onDebugFailure, label: 'reference' })
      : null
    return finish({
      text,
      asks,
      ...(ambiguous ? { ambiguous: true as const } : {}),
      count: judged.count,
      failure: judged.count === null ? (ambiguous ? judged.failure : failed ?? judged.failure) : null,
    }, asked.upstream)
  } catch (error) {
    return finish({
      text,
      asks: [],
      count: null,
      failure: sanitizeReferenceError(error, { onFailure: input.onFailure, onDebugFailure: input.onDebugFailure, label: 'reference' }),
    }, null)
  }
}

/**
 * The audited seller's own vote in its crowd when it was over the line: of its billable asks over the line, the one
 * with the smallest signed count, the reading most in the seller's favour, so the order its asks came in never changes
 * the tally. Free-allowance-covered responses cost the buyer nothing and never establish a paid-overhead vote. Null
 * when no billable ask is over the line. The run and the validator both read the vote with it.
 */
export function auditedOverLineAsk(
  asks: readonly TokenizerSellerRequestV1[],
  reference: number,
  rule: InputOverheadRule = INPUT_OVERHEAD_RULE,
): TokenizerSellerRequestV1 | null {
  let smallest: TokenizerSellerRequestV1 | null = null
  for (const ask of asks) {
    if (ask.signedInputTokens === null || signedFreeAllowance(ask) || !overLine(ask.signedInputTokens, reference, rule)) continue
    if (smallest === null || ask.signedInputTokens < smallest.signedInputTokens!) smallest = ask
  }
  return smallest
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
  const tally = tallyCrowdVotes({
    measured: counts.filter((count): count is number => typeof count === 'number'),
    total: counts.length,
    agreesWithReference: (count) => withinLine(count, reference, rule),
    withinGroup: (candidate, start) => withinLine(candidate, start, rule),
    corroboratingSellers: rule.corroboratingSellers,
    outvoteSellers: rule.outvoteSellers,
  })
  return {
    counts: tally.votes,
    measured: tally.measured, agree: tally.agree, largestGroup: tally.largestGroup, groupCount: tally.groupFirst,
    corroborated: tally.corroborated,
    outvoted: tally.outvoted,
    requests,
    backers,
    others,
  }
}

/**
 * Why the crowd does not back the reference, so a seller over the line is not inflated, or one within it not clean; null
 * when it backs it. `includesAudited`: the audited seller's own count is in the crowd (a seller over the line); a seller
 * within the line is held only to the model's other sellers.
 */
export function inputOverheadCrowdObjection(
  crowd: InputOverheadCrowdV1 | undefined,
  reference: number | null,
  rule: InputOverheadRule = INPUT_OVERHEAD_RULE,
  includesAudited = true,
): string | null {
  if (!crowd) return 'the model\'s other sellers were not asked, so nothing backs the reference'
  if (crowd.outvoted) {
    return `${crowd.largestGroup} of the model's sellers sign about ${crowd.groupCount} input tokens for the long text where the reference counts ${reference} `
      + `and ${crowd.agree} sign the reference's count: the reference is not what they serve`
  }
  if (!crowd.corroborated) {
    return `no other seller of the model counted the long text within the line of the reference's ${reference} tokens in this run `
      + `(${crowd.measured} of ${crowd.counts.length} could be read${includesAudited ? ', this one included' : ''}), so nothing backs the reference`
  }
  const missing = Math.max(0, crowd.counts.length - crowd.measured)
  if (crowdCouldBeOutvoted({ agree: crowd.agree, largestGroup: crowd.largestGroup, missing, outvoteSellers: rule.outvoteSellers })) {
    return `${missing} of ${crowd.counts.length} asked sellers could not be read and could outvote the ${crowd.agree} backing the reference`
  }
  return crowd.agree >= rule.corroboratingSellers ? null : 'the stored crowd does not back the reference'
}

/**
 * Whether the buyer paid for the input the outcome rests on: for a flag an ask over the line, else the ask that cleared the
 * seller, the last one, which ends the seller's asks.
 */
export function inputOverheadPaid(record: Pick<InputOverheadV1, 'seller' | 'outcome' | 'reference' | 'rule'>): boolean {
  const asks = record.outcome === 'inflated'
    ? record.seller.filter((ask) => ask.signedInputTokens !== null && overLine(ask.signedInputTokens, record.reference.count!, record.rule))
    : record.seller.slice(-1)
  return asks.some((ask) => paidRequest(ask, 'inputUsdPerMillion'))
}

/**
 * Whether an input-overhead record is a corroborated clean pass backed by a valid crowd.
 * A crowdless lone-seller clean record stays valid for its own audit's outcome, but does not
 * count as a clearing pass on confirmation. Total on damaged/malformed checkpoints.
 */
export function isCorroboratedInputOverheadClean(
  record: Pick<InputOverheadV1, 'outcome' | 'crowd' | 'reference' | 'rule'>,
): boolean {
  if (!record || typeof record !== 'object' || record.outcome !== 'clean') return false
  const crowd = record.crowd
  if (!crowd || typeof crowd !== 'object' || !Array.isArray(crowd.counts)) return false
  if (typeof crowd.measured !== 'number' || typeof crowd.agree !== 'number' || typeof crowd.largestGroup !== 'number') {
    return false
  }
  const reference = record.reference
  if (!reference || typeof reference !== 'object' || typeof reference.count !== 'number' || !Number.isFinite(reference.count)) {
    return false
  }
  const rule = record.rule
    && typeof record.rule === 'object'
    && typeof record.rule.corroboratingSellers === 'number'
    && typeof record.rule.outvoteSellers === 'number'
    ? record.rule
    : INPUT_OVERHEAD_RULE
  return inputOverheadCrowdObjection(crowd, reference.count, rule, false) === null
}

/** The audit was stopped while the crowd was asked: nothing is decided. Carries the requests already paid. */
export class InputOverheadCrowdIncomplete extends Error {
  constructor(message: string, readonly requests: PaidRequest[]) {
    super(message)
  }
}

/**
 * Reason recorded when every long-text ask to the audited seller was covered by its signed free allowance,
 * leaving no billable ask to establish or clear a paid input-overhead finding.
 */
export const FREE_ALLOWANCE_INCONCLUSIVE_REASON =
  'the seller\'s long-text probes were covered by its free allowance, so no paid input overhead could be judged'

/**
 * What a seller's asks of the long text decide, in ask order (`judgeInputOverheadAsks`):
 * - `clean`: a billable ask was within the line on both sides;
 * - `over`: no billable ask was within the line and at least one billable ask was over it, so the model's other sellers decide (the crowd);
 * - `under`: every billable ask was under the line, which decides nothing;
 * - `free-allowance`: every ask was covered by the seller's signed free allowance, so no paid finding can be established or cleared;
 * - `unread`: an ask's signed count could not be read, which ends the check undecided;
 * - `ask-again`: none of these yet, and the rule asks the seller again.
 */
export type InputOverheadAskDecision = 'clean' | 'over' | 'under' | 'free-allowance' | 'unread' | 'ask-again'

/** One ask's signed input count and whether its signed response was covered by the seller's free allowance. */
export type InputOverheadAskInput = number | null | { count: number | null; freeAllowance?: boolean }

/**
 * The one rule for a seller's asks, for the run and for the validation of a stored record alike: the signed counts in
 * ask order (null: not readable), excluding free-allowance-covered responses from establishing or clearing a paid
 * finding, against the reference's count. `used` is how many of the asks the decision read; an ask after them would be
 * one the run never sends.
 */
export function judgeInputOverheadAsks(
  asks: ReadonlyArray<InputOverheadAskInput>,
  reference: number,
  rule: InputOverheadRule = INPUT_OVERHEAD_RULE,
): { decision: InputOverheadAskDecision; used: number } {
  let over = false
  let billable = false
  const asked = Math.min(asks.length, rule.sellerAsks)
  for (let index = 0; index < asked; index += 1) {
    const entry = asks[index]!
    const count = typeof entry === 'object' && entry !== null ? entry.count : entry
    const freeAllowance = typeof entry === 'object' && entry !== null && entry.freeAllowance === true
    if (count === null) return { decision: 'unread', used: index + 1 }
    // A free-allowance-covered response costs the buyer nothing, so it neither establishes nor clears a paid finding.
    if (freeAllowance) continue
    billable = true
    // Clean only within the line on both sides: an ask far under the model's count clears nothing.
    if (withinLine(count, reference, rule)) return { decision: 'clean', used: index + 1 }
    if (overLine(count, reference, rule)) over = true
  }
  if (asked < rule.sellerAsks) return { decision: 'ask-again', used: asked }
  if (!billable) return { decision: 'free-allowance', used: asked }
  // Within the line on no billable ask. A seller that only signed fewer tokens than the model counts bills no input of its own.
  return { decision: over ? 'over' : 'under', used: asked }
}

function askInputsOf(asks: readonly TokenizerSellerRequestV1[]): InputOverheadAskInput[] {
  return asks.map((asked) => ({ count: asked.signedInputTokens, freeAllowance: signedFreeAllowance(asked) }))
}

/** What a request to a seller needs. */
type SellerAskInput = Omit<SignedSellerRequestInput, 'onSend'>

/**
 * One seller's check: the long text asked until an ask is within the line or cannot be read, `sellerAsks` times at
 * most; then the crowd, when no ask was within the line and one was over it, or when an ask was within it and the model
 * has other sellers (`requireCrowdForClean`). Never rejects.
 */
export async function runInputOverhead(input: SellerAskInput & {
  /** The run's long text with the reference's count. */
  reference: () => Promise<InputOverheadReferenceV1>
  rule?: InputOverheadRule
  /**
   * What the model's sellers sign for the long text: for a seller over the line (`over`) its own smallest over-line count
   * (`auditedOverLineAsk`) included,
   * for one within it (`clean`) only the model's other sellers.
   */
  crowd?: (own: TokenizerSellerRequestV1, reference: InputOverheadReferenceV1, decision: 'over' | 'clean') => Promise<InputOverheadCrowdV1>
  /**
   * The model has other sellers, so a seller within the line is clean only when they back the reference too. Without
   * them, a seller within the line is clean on its own count.
   */
  requireCrowdForClean?: boolean
  /**
   * Told of the seller's first long-text ask as it leaves, before it is answered: its count is the seller's vote for
   * others, so a crowd that needs it waits for it instead of asking the seller again.
   */
  onFirstAsk?: (pending: Promise<TokenizerSellerRequestV1>) => void
  /** Receives safe failure categories / HTTP statuses for default warnings. */
  onFailure?: (summary: string) => void
  /** Receives structured failure diagnostics for debug logging only; never stored in evidence. */
  onDebugFailure?: (detail: FailureDebugDetail) => void
}): Promise<InputOverheadV1> {
  const rule = input.rule ?? INPUT_OVERHEAD_RULE
  const stop = input.clock?.signal ?? input.signal
  const sellerInput: SellerAskInput = { ...input, ...(stop ? { signal: stop } : {}) }
  const seller: TokenizerSellerRequestV1[] = []
  const reference = sanitizeFailedReference(sanitizeInputOverheadReference(await input.reference()), {
    onFailure: input.onFailure,
    onDebugFailure: input.onDebugFailure,
    label: 'reference',
  })
  const done = (outcome: InputOverheadOutcome, reason: string | null): InputOverheadV1 => ({ rule, outcome, reason, reference, seller })
  const count = reference.count
  if (count === null) return done('inconclusive', `no reference to compare with: ${reference.failure ?? 'the reference gave no count'}`)
  let judged = judgeInputOverheadAsks([], count, rule)
  while (judged.decision === 'ask-again') {
    const askIndex = seller.length + 1
    const pending = askSignedInput(sellerInput, rule.maxTokens, reference.text).then((request) => (
      sanitizeSellerRequest(request, {
        stopped: stop?.aborted === true,
        onFailure: input.onFailure,
        onDebugFailure: input.onDebugFailure,
        label: `seller ${input.peerId} ask#${askIndex}`,
      })
    ))
    if (seller.length === 0) input.onFirstAsk?.(pending)
    const request = await pending
    seller.push(request)
    judged = judgeInputOverheadAsks(askInputsOf(seller), count, rule)
  }
  if (judged.decision === 'unread') {
    const unread = seller[seller.length - 1]!
    return done('inconclusive', `the seller's signed input tokens could not be read: ${unread.failureReason ?? 'no signed usage'}`)
  }
  if (judged.decision === 'free-allowance') return done('inconclusive', FREE_ALLOWANCE_INCONCLUSIVE_REASON)
  if (judged.decision === 'under') return done('inconclusive', 'the seller signed fewer input tokens than the model counts, outside the line')
  // Within the line with no other seller of the model to ask: clean on its own count.
  if (judged.decision === 'clean' && !(input.requireCrowdForClean && input.crowd)) return done('clean', null)
  // Over the line on an ask and within it on none, or within it while the model has other sellers. The reference may
  // still be the one that is off, or a seller may count audit texts apart from its buyers': the model's other sellers say.
  const decision = judged.decision
  let crowd: InputOverheadCrowdV1 | undefined
  let unfinished: { reason: string; requests: PaidRequest[] } | null = null
  try {
    // The crowd runs on its own time limit; waiting for other sellers is no time of this seller's audit.
    const ask = input.crowd
    // A seller over the line votes with its smallest over-line ask, whatever order its asks came in; the own vote of a
    // seller within the line is left out of its crowd.
    const own = decision === 'over' ? auditedOverLineAsk(seller, count, rule)! : seller[0]!
    if (ask) crowd = await runOffClock(input.clock, () => ask(own, reference, decision))
  } catch (error) {
    const incomplete = error instanceof InputOverheadCrowdIncomplete
    const reason = sanitizeThrownCategory(error, { stopped: stop?.aborted === true, onFailure: input.onFailure, onDebugFailure: input.onDebugFailure, label: 'crowd' })
    unfinished = { reason, requests: incomplete ? error.requests : [] }
  }
  const paid = crowd?.requests ?? unfinished?.requests ?? []
  const ended = (reason: string): InputOverheadV1 => ({ ...done('inconclusive', reason), ...(paid.length > 0 ? { crowdRequests: paid } : {}) })
  if (stop?.aborted) return ended('the audit was stopped while the model\'s other sellers were asked')
  if (unfinished) return ended(unfinished.reason)
  const objection = inputOverheadCrowdObjection(crowd, count, rule, decision === 'over')
  const backed: InputOverheadOutcome = decision === 'over' ? 'inflated' : 'clean'
  return { ...done(objection === null ? backed : 'inconclusive', objection), ...(crowd ? { crowd } : {}) }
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
  /** The audited model name for witness replay-admission matching (`isReplayWitnessService`). */
  model?: string
  /** The model's sellers the buyer would audit in this run (may list multiple eligible offers per peer). */
  sellers: readonly InputOverheadSeller[]
  reference: (settings: Settings) => Promise<InputOverheadReferenceV1>
  /** Maps `settings` (bank) to an isolation key for reference measurements, generated long texts, and witness votes. */
  settingsKey?: (settings: Settings) => string
  proxyBaseUrl: string
  responseAuthReader: ResponseAuthReader
  limiter: AuditTaskLimiter
  rule?: InputOverheadRule
  requestTimeoutMs?: number
  fetchFn?: typeof fetch
  crowdTimeLimitMs?: number
  /**
   * Told once per bank scope when the model's sellers do not back the reference, so a seller over the line is not inflated or one within
   * it not clean. `includesAudited`: the crowd holds the audited seller's own count (a seller over the line).
   */
  onUnbacked?: (crowd: InputOverheadCrowdV1, reference: number, includesAudited: boolean) => void
  /** Receives safe failure categories / HTTP statuses for default warnings. */
  onFailure?: (summary: string) => void
  /** Receives structured failure diagnostics for debug logging only; never stored in evidence. */
  onDebugFailure?: (detail: FailureDebugDetail) => void
}): InputOverheadScreen<Settings> {
  const rule = input.rule ?? INPUT_OVERHEAD_RULE
  const key = (seller: Pick<InputOverheadSeller, 'peerId'>): string => peerComparisonKey(seller.peerId)
  const peers = new Map<string, InputOverheadSeller[]>()
  for (const seller of input.sellers) addPeerOffer(peers, key(seller), seller)
  type Vote = { seller: InputOverheadSeller; request: TokenizerSellerRequestV1 | null }
  const measuredVote = (vote: Vote | null): boolean => vote?.request?.signedInputTokens != null
  interface BankScope {
    reference: Promise<InputOverheadReferenceV1> | null
    votes: ReturnType<typeof createCrowdVoteCache<Vote>>
    told: boolean
  }
  const scopes = new Map<string, BankScope>()
  const scopeFor = (settings: Settings): BankScope => {
    const scopeId = (input.settingsKey ?? screenSettingsKey)(settings)
    let scope = scopes.get(scopeId)
    if (!scope) {
      scope = {
        reference: null,
        // Each peer/service pair's long-text count for this bank, measured or in flight.
        votes: createCrowdVoteCache<Vote>(measuredVote),
        told: false,
      }
      scopes.set(scopeId, scope)
    }
    return scope
  }
  const ready = (settings: Settings): Promise<InputOverheadReferenceV1> => {
    const scope = scopeFor(settings)
    return (scope.reference ??= input.reference(settings))
  }
  return {
    ready,
    async check(seller, settings, clock) {
      addPeerOffer(peers, key(seller), seller)
      const scope = scopeFor(settings)
      const own = clock ? { clock, signal: clock.signal } : {}
      // Only ask witnesses replay recognizes (`isReplayWitnessService`), so live collection and replay agree.
      const audited: ReplayAuditedModel = { ...(input.model !== undefined ? { model: input.model } : {}), service: seller.service }
      const witnessAliases = replayWitnessAliases(input.model, seller.service)
      const witnessPeersOf = (): Array<readonly [string, InputOverheadSeller]> => replayWitnessPeers(peers, key(seller), audited)
      const crowd = async (ownRequest: TokenizerSellerRequestV1, measured: InputOverheadReferenceV1, decision: 'over' | 'clean'): Promise<InputOverheadCrowdV1> => {
        const witnessPeers = witnessPeersOf()
        const timeLimitMs = input.crowdTimeLimitMs ?? CROWD_TIME_LIMIT_MS
        const deadline = createCrowdDeadline(timeLimitMs, clock?.signal)
        const limit = deadline.signal
        const requests: PaidRequest[] = []
        const inTime = (vote: Promise<Vote>): Promise<Vote | null> => deadline.waitForVote(vote)
        const askAfresh = async (cacheKey: string, other: InputOverheadSeller): Promise<Vote> => {
          // The record fills as tries leave and answers come back: a request the crowd's time cuts off is still counted,
          // but only the tries that left the limiter: one still waiting for a slot is never sent.
          let sent: TokenizerSellerRequestV1 | null = null
          let dispatched = 0
          const asked = askSignedInput(
            sellerAskInput(input, { ...other, serviceAliases: witnessAliases }, { signal: limit }),
            rule.maxTokens,
            measured.text,
            (request) => { sent = request },
            () => { dispatched += 1 },
          ).then(
            (request) => ({
              seller: other,
              request: sanitizeSellerRequest(request, { stopped: limit.aborted, onFailure: input.onFailure, onDebugFailure: input.onDebugFailure, label: `crowd ${other.peerId}` }),
            }),
            () => ({ seller: other, request: null }),
          )
          // Kept before any wait, so a crowd that finds this seller's vote failed too waits for this one.
          scope.votes.track(cacheKey, asked)
          const vote = await inTime(asked)
          const request = sent as TokenizerSellerRequestV1 | null
          if (request && dispatched > 0) requests.push({ requestCount: dispatched, attemptCosts: [...request.attemptCosts] })
          return vote ?? { seller: other, request: null }
        }
        // A seller over the line votes with its own smallest over-line ask; one within it never backs itself: only the
        // others vote.
        const targets: Array<readonly [string, InputOverheadSeller]> = decision === 'over'
          ? [[key(seller), seller], ...witnessPeers]
          : witnessPeers
        const collected = await Promise.all(targets.map(async ([peer, other]): Promise<Vote> => {
          if (peer === key(seller)) return { seller, request: ownRequest }
          return (await resolveReplayWitnessVote({
            cache: scope.votes,
            peer,
            selectedOffer: other,
            peerOffers: peers.get(peer) ?? [],
            audited,
            waitForVote: inTime,
            askAfresh,
            isMeasured: measuredVote,
            hasReply: (vote) => vote.request !== null,
            askedService: (vote) => vote.seller.service,
            signedService: (vote) => vote.request?.responseAuth?.record?.advertisedService,
          })) ?? { seller: other, request: null }
        }))
        // Preserve audit stop separately; at the crowd's own deadline, return completed signed votes + nulls for
        // pending witnesses so `tallyCrowdVotes` decides identically live and on replay.
        if (clock?.signal.aborted) {
          throw new InputOverheadCrowdIncomplete('the audit was stopped', requests)
        }
        const count = measured.count!
        // Every other seller's measured vote, with its signed request: within the line it backs the reference, off it
        // it may outvote the reference. The audited seller's own vote is its smallest over-line ask, stored with the record.
        const backers: InputOverheadBackerV1[] = []
        const others: InputOverheadBackerV1[] = []
        for (const { seller: voter, request } of collected) {
          if (key(voter) === key(seller) || request?.signedInputTokens == null) continue
          const entry: InputOverheadBackerV1 = { peerId: voter.peerId, service: voter.service, request }
          ;(withinLine(request.signedInputTokens, count, rule) ? backers : others).push(entry)
        }
        return inputOverheadCrowd(collected.map((vote) => vote.request?.signedInputTokens ?? null), count, rule, requests, backers, others)
      }
      const hasOtherSellers = witnessPeersOf().length > 0
      const record = await runInputOverhead({
        ...sellerAskInput(input, seller, own),
        rule,
        reference: () => ready(settings),
        crowd,
        requireCrowdForClean: hasOtherSellers,
        ...(input.onFailure ? { onFailure: input.onFailure } : {}),
        ...(input.onDebugFailure ? { onDebugFailure: input.onDebugFailure } : {}),
        // This seller's first long-text ask is its vote for the others on the same bank and service, unless one is known already.
        onFirstAsk: (pending) => {
          scope.votes.rememberIfAbsent(witnessVoteKey(key(seller), seller.service), pending.then((request) => ({ seller, request }), () => ({ seller, request: null })))
        },
      })
      if (record.crowd && record.outcome === 'inconclusive' && !scope.told) {
        scope.told = true
        // A crowd for a seller within the line on a billable ask left that seller out; one for a seller over the line holds it.
        const within = record.seller.some((ask) => ask.signedInputTokens !== null && !signedFreeAllowance(ask) && withinLine(ask.signedInputTokens, record.reference.count!, rule))
        input.onUnbacked?.(record.crowd, record.reference.count!, !within)
      }
      return record
    },
  }
}

// ── reading a record ─────────────────────────────────────────────────────────────────────────────

/** Every request the check paid for, in order: the seller's, then those it sent to the model's other sellers. */
export function inputOverheadPaidRequests(record: InputOverheadV1): PaidRequest[] {
  return [
    // An ask stopped before it left the limiter stays in the record, to say why it is inconclusive, but cost nothing.
    ...paidDispatchedRequests(record.seller),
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
  /** True only when a `clean` outcome is corroborated by a valid signed crowd (required to clear a waiting flag). */
  corroborated?: true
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
  if (record.outcome !== 'inflated' || reference === null || over.length === 0) {
    return {
      rule: record.rule.id,
      outcome: record.outcome,
      ...(isCorroboratedInputOverheadClean(record) ? { corroborated: true as const } : {}),
    }
  }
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

/** The seller's billable signed counts of a record that are over the line of the reference's count, in ask order. */
function overAsks(record: InputOverheadV1, reference: number): number[] {
  return record.seller.flatMap((request) => (
    request.signedInputTokens !== null && !signedFreeAllowance(request) && overLine(request.signedInputTokens, reference, record.rule)
      ? [request.signedInputTokens]
      : []
  ))
}

/** Inflated input in plain words, from the record, with the rule and the crowd. */
export function describeInputOverhead(record: InputOverheadV1): string {
  const summary = summarizeInputOverhead(record)
  const over = record.reference.count === null ? 0 : overAsks(record, record.reference.count).length
  const billable = record.seller.filter((request) => !signedFreeAllowance(request)).length
  const hasCovered = billable < record.seller.length
  const asks = over === billable && billable > 0
    ? hasCovered
      ? `on each of ${billable} billable ask${billable === 1 ? '' : 's'}`
      : `on each of ${billable} asks`
    : hasCovered
      ? `on ${over} of ${billable} billable ask${billable === 1 ? '' : 's'} (none billable within the line)`
      : `on ${over} of ${billable} asks (none within the line)`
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
export function validateInputOverhead(
  record: InputOverheadV1,
  context: { auditedPeerId?: string; auditedService: string; model?: string },
): void {
  const rule = inputOverheadRuleById(record.rule?.id)
  if (!rule || canonicalJsonStringify(rule) !== canonicalJsonStringify(record.rule)) throw new Error('input overhead check uses an unknown rule')
  const fail = (outcome: InputOverheadOutcome): void => {
    if (record.outcome !== outcome) throw new Error(`input overhead check outcome ${record.outcome} does not follow from its asks (${outcome})`)
  }
  const reference = record.reference
  if (!reference || typeof reference !== 'object') throw new Error('input overhead check has no long text')
  if (Object.hasOwn(reference, 'upstream')) {
    throw new Error('input overhead check reference must not store upstream metadata')
  }
  if (!isInputOverheadText(reference.text, rule)) throw new Error('input overhead check asks a text the rule does not')
  if (!Array.isArray(reference.asks) || reference.asks.some((ask) => (
    !ask || typeof ask !== 'object' || typeof ask.cachedInput !== 'boolean' || Object.hasOwn(ask, 'cache')
  ))) {
    throw new Error('input overhead check: reference asks are not well formed')
  }
  const count = reference.ambiguous === true ? null : referenceCount(reference.asks, rule).count
  if (count !== reference.count) throw new Error('input overhead check: the reference\'s count does not follow from its asks')
  if (record.seller.length > rule.sellerAsks) throw new Error('input overhead check asked the seller more often than the rule allows')
  const requestIds = record.seller.flatMap((request) => request.requestIds)
  if (new Set(requestIds).size !== requestIds.length) throw new Error('input overhead check counts one request more than once')
  if (count === null && record.seller.length > 0) throw new Error('input overhead check asked the seller without a reference')
  for (const request of record.seller) {
    const problem = checkSignedInput(request, reference.text)
    if (problem === 'usage') throw new Error('input overhead check: the seller\'s input tokens are not the ones in its signed responses')
    if (problem === 'mismatch') throw new Error('input overhead check: the seller\'s signed request is not the long text')
  }
  // The run's own rule (`judgeInputOverheadAsks`) on the stored counts and signed free-allowance coverage: it must have read every ask, and need no more.
  const judged = count === null ? null : judgeInputOverheadAsks(askInputsOf(record.seller), count, rule)
  if (judged && judged.used < record.seller.length) throw new Error('input overhead check asked the seller after the check had ended')
  if (judged?.decision === 'ask-again') throw new Error('input overhead check asked the seller fewer times than the rule asks')
  const decision = judged?.decision
  // The crowd is asked for a seller over the line on an ask and within it on none, and for one within it on an ask when
  // the model has other sellers. A crowd for a seller within the line leaves that seller out: it never backs itself.
  const asksCrowd = decision === 'over' || decision === 'clean'
  const includesAudited = decision === 'over'
  if (record.crowdRequests && (record.crowd || !asksCrowd || record.outcome !== 'inconclusive')) {
    throw new Error('input overhead check stores the requests of a crowd it does not leave undecided')
  }
  if (record.crowd) {
    if (!asksCrowd) throw new Error('input overhead check stores a crowd for a seller that was neither over the line nor within it on an ask')
    const crowd = record.crowd
    if (!Array.isArray(crowd.counts) || !Array.isArray(crowd.backers) || !Array.isArray(crowd.others) || !Array.isArray(crowd.requests)) {
      throw new Error('input overhead check crowd is not well formed')
    }
    const tallied = inputOverheadCrowd(crowd.counts, count!, rule, crowd.requests, crowd.backers, crowd.others)
    if (canonicalJsonStringify(tallied) !== canonicalJsonStringify(crowd)) throw new Error('input overhead check crowd does not follow from its counts')
    const own = includesAudited ? auditedOverLineAsk(record.seller, count!, rule)?.signedInputTokens ?? null : null
    if (includesAudited && (own === null || !crowd.counts.includes(own))) throw new Error('input overhead check crowd leaves out the seller\'s own count')
    const audited: ReplayAuditedModel = { ...(context.model !== undefined ? { model: context.model } : {}), service: context.auditedService }
    validateVoters(crowd, own, reference.text, count!, rule, new Set(requestIds), context.auditedPeerId, audited)
  }
  let outcome: InputOverheadOutcome = 'inconclusive'
  if (decision === 'over') {
    outcome = inputOverheadCrowdObjection(record.crowd, count, rule, true) === null ? 'inflated' : 'inconclusive'
  } else if (decision === 'clean') {
    if (record.crowd) outcome = inputOverheadCrowdObjection(record.crowd, count, rule, false) === null ? 'clean' : 'inconclusive'
    else if (record.crowdRequests) outcome = 'inconclusive'
    // Without a crowd: the model's only seller is clean on its own count, and a crowd that was stopped or ran out of
    // time before it sent a request leaves it undecided.
    else outcome = record.outcome === 'inconclusive' ? 'inconclusive' : 'clean'
  }
  fail(outcome)
}

/**
 * The crowd's votes against its tallies: every measured count is the audited seller's own smallest over-line ask, a backer's or
 * another seller's off the reference, each of them another peer's own signed request for the long text, within the line
 * for a backer and off it for the others. A count no signed request stands behind is refused: it could outvote the backers.
 */
function validateVoters(
  crowd: InputOverheadCrowdV1,
  /** The audited seller's own count when the crowd holds it (a seller over the line); null when it is left out. */
  own: number | null,
  text: string,
  count: number,
  rule: InputOverheadRule,
  requestIds: Set<string>,
  auditedPeerId: string | undefined,
  audited: ReplayAuditedModel,
): void {
  if (crowd.backers.length !== crowd.agree) throw new Error(`input overhead check crowd counts ${crowd.agree} seller(s) within the line but holds the signed answers of ${crowd.backers.length}`)
  // The audited seller's own count, when held, is off the line (it is over it), so every other count off it is another seller's.
  const off = crowd.measured - crowd.agree - (own === null ? 0 : 1)
  if (crowd.others.length !== off) throw new Error(`input overhead check crowd counts ${off} other seller(s) off the line but holds the signed answers of ${crowd.others.length}`)
  const peers = new Set(auditedPeerId ? [peerComparisonKey(auditedPeerId)] : [])
  const verified: number[] = own === null ? [] : [own]
  const check = (voter: InputOverheadBackerV1, where: string, within: boolean): void => {
    if (!voter || typeof voter.peerId !== 'string' || peers.has(peerComparisonKey(voter.peerId))) throw new Error(`${where} is the audited seller or another seller of the crowd`)
    peers.add(peerComparisonKey(voter.peerId))
    const request = voter.request
    if (!request || !Array.isArray(request.requestIds)) throw new Error(`${where} stores no request`)
    const problem = checkSignedInput(request, text)
    if (problem === 'usage') throw new Error(`${where}: its input tokens are not the ones in its signed responses`)
    if (problem === 'mismatch') throw new Error(`${where}: its signed request is not the long text`)
    const signer = request.responseAuth?.record?.sellerPeerId
    if (typeof signer !== 'string' || peerComparisonKey(signer) !== peerComparisonKey(voter.peerId)) throw new Error(`${where}: its response is not signed by it`)
    // A vote about the audited model: signed for a name replay recognizes (`isReplayWitnessService`), whatever service is stored beside it.
    if (!isReplayWitnessService(request.responseAuth?.record?.advertisedService, audited)) {
      throw new Error(`${where}: its response is signed for another model than the one audited`)
    }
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

/** One deterministic integer seed for each document shape (0 to `ORDINARY_DOCUMENT_SHAPES` - 1), in shape order. */
function documentShapeSeeds(): number[] {
  const byShape = new Map<number, number>()
  for (let seed = 1; byShape.size < ORDINARY_DOCUMENT_SHAPES && seed < 1_000; seed += 1) {
    const shape = ordinaryDocumentShape(fixedSequence(seed))
    if (!byShape.has(shape)) byShape.set(shape, seed)
  }
  return Array.from({ length: ORDINARY_DOCUMENT_SHAPES }, (_, shape) => byShape.get(shape)!)
}

/**
 * The check's block of the rules fingerprint (`RecordCheck.fingerprint`): its rule, a long text written from a fixed
 * sequence plus hashes of every document shape, and what the line on both sides, the reference's count and the crowd
 * give for fixed inputs.
 */
export function inputOverheadFingerprint(): Record<string, unknown> {
  return {
    rule: INPUT_OVERHEAD_RULE,
    text: generateInputOverheadText(fixedSequence(1)),
    // Every document shape's length and SHA-256, so editing any shape or length spread moves the compat rules hash.
    sampleTexts: documentShapeSeeds().map((seed) => {
      const sample = generateInputOverheadText(fixedSequence(seed))
      return [ordinaryDocumentShape(fixedSequence(seed)), seed, sample.length, createHash('sha256').update(sample).digest('hex')]
    }),
    // Signed count, reference count: around the line on both sides, on a short text and on a long one.
    overLine: SAMPLE_LINES.map(([signed, reference]) => overLine(signed, reference)),
    withinLine: SAMPLE_LINES.map(([signed, reference]) => withinLine(signed, reference)),
    referenceCounts: SAMPLE_REFERENCE_ASKS.map((asks) => referenceCount(asks).count),
    // What signed counts in ask order decide against a reference of 5,000 (`judgeInputOverheadAsks`).
    judged: SAMPLE_ASK_SEQUENCES.map((counts) => {
      const judged = judgeInputOverheadAsks(counts, 5_000)
      return [judged.decision, judged.used]
    }),
    // Free-allowance-covered asks neither establish nor clear a paid finding against a reference of 5,000.
    freeAllowanceJudged: SAMPLE_FREE_ALLOWANCE_SEQUENCES.map((asks) => {
      const judged = judgeInputOverheadAsks(asks, 5_000)
      return [judged.decision, judged.used]
    }),
    // The audited seller's crowd vote from its asks, in both orders, against a reference of 5,000 (`auditedOverLineAsk`).
    auditedVotes: SAMPLE_AUDITED_ASKS.map((counts) => [counts, [...counts].reverse()].map((asks) => auditedOverLineAsk(
      asks.map((signedInputTokens) => ({ signedInputTokens }) as TokenizerSellerRequestV1),
      5_000,
    )?.signedInputTokens ?? null)),
    crowds: SAMPLE_CROWDS.map((counts) => {
      const crowd = inputOverheadCrowd(counts, 5_000)
      return [crowd.corroborated, crowd.outvoted, inputOverheadCrowdObjection(crowd, 5_000) === null]
    }),
  }
}

const SAMPLE_ASK_SEQUENCES: ReadonlyArray<ReadonlyArray<number | null>> = [
  [5_100], [11_501, 5_000], [11_501, 3_775], [3_775, 11_501], [3_775, 3_775], [11_501, null], [4_789, 4_790], [11_501],
]

const SAMPLE_FREE_ALLOWANCE_SEQUENCES: ReadonlyArray<ReadonlyArray<InputOverheadAskInput>> = [
  [{ count: 11_501, freeAllowance: true }, { count: 11_501, freeAllowance: true }],
  [{ count: 5_000, freeAllowance: true }, { count: 5_000, freeAllowance: true }],
  [{ count: 5_000, freeAllowance: true }, { count: 11_501, freeAllowance: false }],
  [{ count: 11_501, freeAllowance: true }, { count: 5_000, freeAllowance: false }],
  [{ count: 11_501, freeAllowance: false }, { count: 5_000, freeAllowance: true }],
  [{ count: 11_501, freeAllowance: true }, { count: 3_775, freeAllowance: false }],
]

const SAMPLE_AUDITED_ASKS: ReadonlyArray<readonly number[]> = [[3_750, 6_500], [6_500, 7_200]]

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
  [11_501, 5_000, null],
  [5_000, null],
  [5_000, null, null],
]
