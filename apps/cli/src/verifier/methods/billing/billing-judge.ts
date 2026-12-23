// The billing check's judge (rule `billing-v1`): whether what a seller bills for a multi-turn agent conversation adds
// up to what was sent and delivered, whether the cache usage it reports is possible, and how much of a repeated prefix it
// serves as cached. The buyer's signed payment step of each call is held against its usage too, as a report only.
//
// Pure and deterministic: no `node:*` modules, no clock, no randomness and no dynamic imports. Its only runtime imports
// are pure ones: the buyer's own cost calculation (`computeCostUsdc` from `@antseed/node`) and the shared token line
// (`../shared/token-tolerance.js`). `runBilling`, `validateBilling`, `verifier submit` and a confirming auditor all run
// this exact code, and its behaviour on fixed samples is part of the rules fingerprint (`billingJudgeFingerprint`).
//
// The canary (one audit of one seller): growing sessions, each an agent conversation behind a fresh nonce whose prompt
// grows every turn (every prompt a prefix of the next), and one prefix-edit session: a cold call, two warm turns, an
// edit inside a later message (the first message untouched), an edit inside the system prompt, a prompt changed from
// its first character, and a return to the unchanged branch.
//
// What can make the check flag (a DIFF once a second auditor's repeat flags too):
// - overbilling: input (`INFLATED_INPUT`) or output (`OUTPUT_INFLATED`) billed beyond the reference's count of what was
//   sent or delivered, more than `costTolerancePercent` above the most an honest seller could bill, with the model's
//   other sellers backing the reference (`referenceBacked`);
// - cache usage no cache can produce: a read above what was sent on the call (`CACHED_ABOVE_INPUT`), or reads past an edit
//   (`READ_PAST_EDIT`), above the whole earlier prompt (`READ_ABOVE_PREFIX`) or on a first call behind a fresh nonce
//   (`FIRST_CALL_READ`) on at least `impossibleMinCalls` calls, after a fixed prefix of the seller's own is exonerated
//   (`evaluateFixedPrefixExoneration`). These need no other seller to back the reference. A read past an edit
//   accuses only when the reference counted the edit's exact unchanged prefix (`edit.refKept`); without that count it is
//   reported only.
// Output suspects the reference could not count, enough of them to change the output verdict, leave the check
// inconclusive (`UNMEASURED_OUTPUT`) rather than clean, unless something else already flags.
// The buyer's signed payment step for each call is held against the call's usage too (`PAID_ABOVE_USAGE`), as a local
// report/diagnostic finding only: the step is how far the buyer's cumulative SpendingAuth on the seller's channel grew
// when the call was signed for, and it can include other requests to the seller still owed then. It never makes the
// check flag and never projects onto on-chain `CLAIM_OVERCHARGE`.
// Cache recognition (`judgeCacheRecognition`: h and its interval, retention, edit reuse, branch hits and their findings)
// is report and routing evidence only: it never makes the check flag and never keeps a SAME from standing.

import { computeCostUsdc } from '@antseed/node'
import { median } from '../../../statistics.js'
import { inputCharged, overTokenLine, tallyCrowdVotes, withinTokenLine, type TokenTolerance } from '../shared/token-tolerance.js'

// ── rule ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A tolerance of `percent` percent of a token count plus `tokens` tokens. */
export type BillingTolerance = TokenTolerance

export interface BillingRule {
  readonly id: string
  /** Growing sessions per audit (the first with standard turns, the second with long tool results). */
  readonly growingSessions: number
  /** Calls per growing session: one cold call, then warm turns. */
  readonly turnsPerSession: number
  /** Calls of the prefix-edit session. */
  readonly editSessionCalls: number
  /** The pause between two calls of a session, drawn in seconds. */
  readonly gapRangeS: readonly [number, number]
  /** The pause before a retention resume call, when the run sends one. */
  readonly retentionPauseS: number
  /** A call this soon after the previous one is inside every provider's cache lifetime. */
  readonly lifetimeS: number
  /** A prompt shorter than this is not cacheable (the smallest provider minimum). */
  readonly minCacheable: number
  /** How far a call's input total may be above the reference's count of its prompt (template, translation). */
  readonly promptTolerance: BillingTolerance
  /** How far apart a session's overheads (input total minus the reference's count) may be. */
  readonly overheadStability: BillingTolerance
  /** How far a read may pass the whole earlier prompt (a template's trailing tokens) before it is impossible. */
  readonly readSlack: BillingTolerance
  /** How far an edit call's read may pass the unchanged part (known in characters, read in tokens). */
  readonly editSlack: BillingTolerance
  /** How far apart a seller's own fixed prefix may read, across sessions and against the fully edited call. */
  readonly fixedPrefixSlack: BillingTolerance
  /** A first-call read up to this is no evidence (a host's own cached preamble, a minimum block). */
  readonly firstCallReadAllowance: number
  /** Input or output billed more than this percent above the honest bound is overbilling. */
  readonly costTolerancePercent: number
  /** A measured call's visible output may pass the reference's count of its answer by this many tokens... */
  readonly outputMinExcessTokens: number
  /** ...or by this percent of it, whichever is more. */
  readonly outputExcessPercent: number
  /** OUTPUT_INFLATED needs this many inflated calls. */
  readonly outputMinFlagCalls: number
  /** The free pre-screen's bound on honest visible tokens: at least this many... */
  readonly outputQuickMinTokens: number
  /** ...or half the visible characters plus this many. */
  readonly outputQuickSlackTokens: number
  /** A payment counts above the usage when it passes the claim cap and the usage's cost by at least this much. */
  readonly paidMinExcessMicroUsd: number
  /** PAID_ABOVE_USAGE needs this many calls above the cap. */
  readonly paidMinFlagCalls: number
  /** READ_PAST_EDIT, READ_ABOVE_PREFIX and FIRST_CALL_READ flag on their own from this many calls. */
  readonly impossibleMinCalls: number
  /** Fewer answered calls than this decide nothing. */
  readonly minAnsweredCalls: number
  /** A growing session needs this many answered calls before a clean outcome. */
  readonly minSessionCalls: number
  /** Every call billed under this share of the reference's count: broken metering. */
  readonly brokenBelowShare: number
  /** Every call this far below the reference, stably: counted with another tokenizer. */
  readonly wrongTokenizerBelowPercent: number
  /** A first call under this share of the reference while later calls count right: a cache write left out. */
  readonly coldUndercountShare: number
  /** A cached price below this share of the input price is an advertised discount. */
  readonly discountBelow: number
  /** A warm call reading at least this share of the earlier prompt is a hit; under `missShare` a miss. */
  readonly hitShare: number
  readonly missShare: number
  /** Calls up to this position are a cache's warm-up, left out of the steady-miss test. */
  readonly warmupThrough: number
  /** The steady-state miss rate an honest cache may have. */
  readonly honestMissRate: number
  /** STEADY_MISSES needs a binomial tail below this against `honestMissRate`. */
  readonly alpha: number
  /** Fewer warm calls than this: no recognition verdict. */
  readonly minWarmCalls: number
  /** Recognition whose upper bound is below this, with a discount advertised: LOW_RECOGNITION. */
  readonly lowRecognition: number
  /** No warm hit and recognition below this: `no-recognition`. */
  readonly noRecognition: number
  /** The seller's on-chain share above the upper bound by this much: AUDIT_BELOW_CHAIN. */
  readonly chainGap: number
  /** Other sellers that must count within the line of the reference before an accusation resting on it stands. */
  readonly corroboratingSellers: number
  /** Sellers agreeing on another count that outvote the reference when they outnumber those backing it. */
  readonly outvoteSellers: number
}

const tolerance = (percent: number, tokens: number): BillingTolerance => Object.freeze({ percent, tokens })

/** The rule: 2 growing sessions of 8 calls and a 7-call prefix-edit session (23 calls per seller). */
export const BILLING_RULE: BillingRule = Object.freeze({
  id: 'billing-v1',
  growingSessions: 2,
  turnsPerSession: 8,
  editSessionCalls: 7,
  gapRangeS: Object.freeze([8, 15]) as unknown as readonly [number, number],
  retentionPauseS: 420,
  lifetimeS: 240,
  minCacheable: 1_024,
  promptTolerance: tolerance(1, 160),
  overheadStability: tolerance(2, 160),
  readSlack: tolerance(1, 32),
  editSlack: tolerance(3, 128),
  fixedPrefixSlack: tolerance(3, 128),
  firstCallReadAllowance: 1_024,
  costTolerancePercent: 2,
  outputMinExcessTokens: 16,
  outputExcessPercent: 25,
  outputMinFlagCalls: 2,
  outputQuickMinTokens: 24,
  outputQuickSlackTokens: 16,
  paidMinExcessMicroUsd: 2,
  paidMinFlagCalls: 2,
  impossibleMinCalls: 2,
  minAnsweredCalls: 3,
  minSessionCalls: 3,
  brokenBelowShare: 0.1,
  wrongTokenizerBelowPercent: 5,
  coldUndercountShare: 0.5,
  discountBelow: 0.9,
  hitShare: 0.5,
  missShare: 0.05,
  warmupThrough: 4,
  honestMissRate: 0.1,
  alpha: 0.001,
  minWarmCalls: 12,
  lowRecognition: 0.5,
  noRecognition: 0.1,
  chainGap: 0.25,
  corroboratingSellers: 1,
  outvoteSellers: 2,
})

const RULES: ReadonlyMap<string, BillingRule> = new Map([BILLING_RULE].map((rule) => [rule.id, rule]))

/** The rule stored evidence was judged by; undefined for an id this CLI does not know. */
export function billingRuleById(id: string): BillingRule | undefined {
  return RULES.get(id)
}

// ── input ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * One response's signed usage as the buyer bills it (the fields of the strict signed reading the judge needs).
 * `totalInput` is every input token billed: fresh, cache writes and cache reads; `cachedRead` is billed at the cached
 * price, the rest at the input price.
 */
export interface BillingCallUsage {
  totalInput: number
  cachedRead: number
  cacheWrite: number
  outputTokens: number
  /** Reasoning tokens the usage itemises (a part of `outputTokens`); null when it itemises none. */
  reasoningTokens: number | null
  /** Whether the response shows any reasoning: a block, a field, or a non-zero itemised count. */
  reasoningMarker: boolean
  /** The visible answer delivered (no reasoning); null when unreadable. */
  visibleText: string | null
  /** The model finished cleanly, not on a length limit or a filter. */
  finished: boolean
  /** Whether the usage carries any cache member, even a zero one. */
  cacheFields: boolean
}

/** A call's own advertised prices, in USD per million tokens; no cached price means cached input costs the input price. */
export interface BillingCallPrices {
  inputUsdPerMillion: number
  outputUsdPerMillion: number
  cachedInputUsdPerMillion?: number | null
}

/**
 * Where an edit call changes the prompt: inside a later message (the first message untouched), inside the system
 * prompt, from the first character, or not at all (a return to an earlier, unchanged branch).
 */
export type BillingEditScope = 'later-message' | 'system' | 'full' | 'branch'

export interface BillingCanaryCall {
  /** 1-based position in the session. */
  call: number
  /**
   * `cold`: the session's first call. `warm`: the conversation continued. `resume`: the conversation continued after a
   * pause beyond the cache lifetime (retention; never counted in recognition). `edit`: an earlier call's prompt with
   * only its first `edit.kept` share (in characters) unchanged, or at `kept` 1 that prompt continued. `edit.refKept`
   * is the reference's token count of exactly that unchanged prefix, for an edit with `kept` below 1; null or absent
   * when it was not counted (a stored record from before it was, or a reference that failed), and the bound on the
   * call's read is then reported only.
   */
  kind: 'cold' | 'warm' | 'resume' | 'edit'
  edit?: { of: number; kept: number; scope: BillingEditScope; refKept?: number | null }
  /** Seconds since the previous call of the session ended; null on call 1. */
  gapS: number | null
  /** The reference's count of this call's prompt; null when unknown. */
  refPrompt: number | null
  /** The reference's count of the visible answer, measured only for output suspects (`outputSuspects`). */
  refAnswer?: number | null
  /** The signed usage; null when the call failed or its usage could not be read. */
  usage: BillingCallUsage | null
  /** The prices the call was billed at; null when unknown. */
  prices: BillingCallPrices | null
  /** Micro-USDC the buyer signed for this call (the auditor's own channel); null or absent when unknown. */
  paidMicroUsd?: bigint | null
  /**
   * The call's signed answer is of a retry, sent with the same bytes as an earlier try: that try may have been served
   * and cached before its answer was lost, so the call can read its own prompt. No cache accusation rests on what it read, and no other call's
   * cache bound rests on it. Its signed usage is judged as any other call's on everything else.
   */
  retried?: boolean
  /**
   * The call was served under the seller's free allowance (signed `x-antseed-free-tier: covered`): the buyer owed
   * nothing for it, so it contributes 0 to monetary billed and fair totals and never produces a monetary overbilling
   * DIFF, while its signed usage still feeds cache checks and token-count diagnostics.
   */
  freeAllowance?: boolean
}

export interface BillingCanarySession {
  id: string
  kind: 'growing' | 'edit'
  calls: readonly BillingCanaryCall[]
}

/** How the model's other sellers count a prompt the reference counts as `reference` (null entries: no count). */
export interface BillingCrowd {
  reference: number
  counts: ReadonlyArray<number | null>
}

export interface BillingCanaryInput {
  sessions: readonly BillingCanarySession[]
  /** Cached input the reference itself reports on a first call: a host preamble every request starts with. */
  refFirstCallCached: number
  /** The crowd that backs the reference; null when no other seller counted. */
  crowd: BillingCrowd | null
  /**
   * The seller's reasoning stays on (thinking discovery fell back, or its setting leaves it on): unitemised output is not
   * judged. An itemised count, 0 included, is still taken off and the rest judged; a reported 0 is set aside only when the
   * seller's own calls show reasoning (`sellerReasoningSeen`).
   */
  reasoningUnsuppressed?: boolean
  /** The probe's cache breakpoints were dropped on the way (a plain-chat fallback): low recognition is inconclusive. */
  breakpointsDropped?: boolean
  /** The seller's own cache share on chain over the same window, when known. */
  chainShare?: number | null
}

// ── findings and results ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Accusations (can make the check flag): INFLATED_INPUT, OUTPUT_INFLATED, CACHED_ABOVE_INPUT, READ_PAST_EDIT,
 * READ_ABOVE_PREFIX, FIRST_CALL_READ. Supporting: UNSTABLE_OVERHEAD (overheads of one session apart, reported beside
 * INFLATED_INPUT, never flagging on its own). Metering (report only): WRONG_TOKENIZER, BROKEN_METERING, COLD_UNDERCOUNT,
 * UNDERCOUNT. Payment (report only): PAID_ABOVE_USAGE, the buyer's signed channel step for a call above its usage.
 * Context: SELLER_PREAMBLE (an exonerated fixed prefix of the seller's own), REFERENCE_NOT_BACKED, NO_REFERENCE,
 * INSUFFICIENT_CALLS, INCOMPLETE, UNMEASURED_OUTPUT (output suspects the reference did not count, enough to change the
 * output verdict). A READ_PAST_EDIT on an edit whose unchanged prefix has no reference count is reported only.
 */
export type BillingFindingCode =
  | 'INFLATED_INPUT' | 'OUTPUT_INFLATED' | 'CACHED_ABOVE_INPUT' | 'READ_PAST_EDIT' | 'READ_ABOVE_PREFIX' | 'FIRST_CALL_READ'
  | 'PAID_ABOVE_USAGE' | 'UNSTABLE_OVERHEAD'
  | 'WRONG_TOKENIZER' | 'BROKEN_METERING' | 'COLD_UNDERCOUNT' | 'UNDERCOUNT'
  | 'SELLER_PREAMBLE' | 'REFERENCE_NOT_BACKED' | 'NO_REFERENCE' | 'INSUFFICIENT_CALLS' | 'INCOMPLETE' | 'UNMEASURED_OUTPUT'

export interface BillingFinding {
  code: BillingFindingCode
  /** `<session>#<call>` of the calls the finding is about; empty when it is about the canary as a whole. */
  calls: string[]
  detail: string
}

/** Findings that are cache usage no cache can produce. */
export const IMPOSSIBLE_CACHE_CODES: ReadonlySet<BillingFindingCode> = new Set(['CACHED_ABOVE_INPUT', 'READ_PAST_EDIT', 'READ_ABOVE_PREFIX', 'FIRST_CALL_READ'])
/** Every finding that can make the check flag. */
export const BILLING_ACCUSATIONS: ReadonlySet<BillingFindingCode> = new Set([
  'INFLATED_INPUT', 'OUTPUT_INFLATED', 'CACHED_ABOVE_INPUT', 'READ_PAST_EDIT', 'READ_ABOVE_PREFIX', 'FIRST_CALL_READ',
])

/**
 * Cache recognition findings, all report and routing evidence: STEADY_MISSES, LOW_RECOGNITION, NO_WARM_HITS (with
 * WRITES_NEVER_READ, NO_CACHE_FIELDS or TOKEN_SIZED_READ saying how), AUDIT_BELOW_CHAIN; context BREAKPOINTS_DROPPED,
 * NO_DISCOUNT_OFFERED, RESUME_HIT.
 */
export type CacheFindingCode =
  | 'STEADY_MISSES' | 'LOW_RECOGNITION' | 'NO_WARM_HITS' | 'WRITES_NEVER_READ' | 'NO_CACHE_FIELDS' | 'TOKEN_SIZED_READ'
  | 'AUDIT_BELOW_CHAIN' | 'BREAKPOINTS_DROPPED' | 'NO_DISCOUNT_OFFERED' | 'RESUME_HIT'

export interface CacheFinding {
  code: CacheFindingCode
  calls: string[]
  detail: string
}

/**
 * `impossible-usage`: the billing judge found cache usage no cache can produce (set by `judgeBillingCanary`), so no
 * recognition is credited. `no-recognition`: a discount advertised and (almost) never applied. `low-recognition`:
 * applied, far less than an honest cache would. `measured`: recognition published, nothing against it. `inconclusive`:
 * too few warm calls, or a path that dropped the probe's breakpoints with low recognition.
 */
export type CacheVerdict = 'impossible-usage' | 'no-recognition' | 'low-recognition' | 'measured' | 'inconclusive'

export interface CacheRecognition {
  verdict: CacheVerdict
  /** Tokens read over tokens cacheable on warm calls inside the lifetime; null when there were none. */
  h: number | null
  /** 95% interval of `h` from the variation between sessions (a ratio estimator, sessions as clusters). */
  hLow: number | null
  hHigh: number | null
  sessions: number
  warmCalls: number
  hits: number
  steadyCalls: number
  steadyMisses: number
  steadyMissP: number
  /** Resume calls after a pause beyond the lifetime, the hits among them, and their share; null without a resume call. */
  resumeCalls: number
  resumeHits: number
  retained7m: number | null
  /** Edit calls that kept a cacheable part, and the share of the unchanged parts they read (null: none). */
  editCalls: number
  editShare: number | null
  /** The same for edits inside the system prompt (and from the first character) and inside a later message. */
  systemEditShare: number | null
  laterMessageEditShare: number | null
  /** Returns to an unchanged earlier branch, and how many read at least `hitShare` of it. */
  branchCalls: number
  branchHits: number
  /** The cached price over the input price (median over the calls); null without prices. */
  discountRatio: number | null
  findings: CacheFinding[]
}

/** The message-1 fixed-prefix rule's result. */
export interface FixedPrefixExoneration {
  /**
   * `none`: no first-call read above the allowance. `exonerated`: reads above it are a fixed prefix of the seller's
   * own (SELLER_PREAMBLE). `unverified`: they could not be checked against the reference (missing, or not backed by
   * the crowd while only that check fails), so nothing is held against the seller and the prefix is allowed.
   * `failed`: they are no prefix of the seller's own (FIRST_CALL_READ).
   */
  status: 'none' | 'exonerated' | 'unverified' | 'failed'
  /** Tokens of every prompt a cache may hold before any of the buyer's text. */
  honestFixedPrefix: number
  allowance: number
  /** The read of the call changed from its first character; null when unknown. */
  fullEditRead: number | null
  /** The three conditions on the reads above the allowance; null where a condition could not be evaluated. */
  boundedByFullEdit: boolean | null
  stableAcrossSessions: boolean | null
  coveredByExtraInput: boolean | null
  /** First calls whose read is above the allowance. */
  calls: string[]
  /**
   * Every full-edit call answered was retried, so none is an observation (it may read what its own earlier try cached):
   * (i) is unknown because of the retry, not because the seller's full edit missed or contradicted the prefix. Present
   * only when true.
   */
  fullEditRetried?: true
  /** The largest read fits every prompt that would share it: the prefix is allowed whatever the crowd says. Present only when true. */
  fitsEveryPrompt?: true
}

export type OutputSkip = 'failed' | 'unfinished' | 'no-visible-text' | 'hidden-reasoning' | 'reasoning-unsuppressed'

export interface OutputScreen {
  /** Whether the visible output can be bounded at all; reasoning that is not itemised cannot. */
  eligible: boolean
  skip: OutputSkip | null
  /** Billed output minus itemised reasoning. */
  visibleBilled: number | null
  /** The free bound on honest visible tokens: max(quick min, half the characters + slack). */
  quickBound: number | null
  /** Eligible and above the free bound: the reference must count the answer. */
  suspect: boolean
}

export interface OutputCallJudgement extends OutputScreen {
  id: string
  refAnswer: number | null
  /** The most visible output an honest seller could bill for the answer; null when not measured. */
  allowed: number | null
  flagged: boolean
}

export interface OutputInflation {
  calls: OutputCallJudgement[]
  suspects: string[]
  /**
   * Suspects whose answer the reference did not count: never flagged, and when enough of them could still make the
   * output overbilled, the check is inconclusive (`UNMEASURED_OUTPUT`) instead of clean.
   */
  unmeasured: string[]
  flagged: string[]
  inflated: boolean
}

export interface PaidCallJudgement {
  id: string
  /** Decimal micro-USDC strings, so the judgement stays JSON. */
  paidMicroUsd: string
  fairMicroUsd: string
  maxMicroUsd: string
  flagged: boolean
}

export interface PaidAboveUsage {
  /** Calls with a known payment and prices. */
  checked: number
  calls: PaidCallJudgement[]
  flagged: string[]
  aboveUsage: boolean
}

export interface BillingBill {
  /** Micro-USD billed for the calls judged, and the most an honest seller could bill for them, input and output apart. */
  inputMicroUsd: number
  fairInputMicroUsd: number
  outputMicroUsd: number
  fairOutputMicroUsd: number
  /** (billed - fair) / fair in percent, one decimal; negative when below the honest bound. */
  inputExcessPercent: number
  outputExcessPercent: number
  inputOverbilled: boolean
  outputOverbilled: boolean
}

/**
 * `flag`: DIFF-eligible (overbilling or impossible cache usage; a payment above the usage is reported only).
 * `inconclusive`: no reference, too few answers, an incomplete canary, or an accusation resting on a reference the
 * crowd does not back. `clean`.
 */
export type BillingOutcome = 'clean' | 'flag' | 'inconclusive'

export interface BillingJudgement {
  rule: string
  outcome: BillingOutcome
  /** Why the outcome is not clean; null when clean. */
  reason: string | null
  /** The accusations that made the check flag (empty unless `flag`). */
  diffFindings: BillingFindingCode[]
  findings: BillingFinding[]
  answeredCalls: number
  referenceBacked: boolean
  fixedPrefix: FixedPrefixExoneration
  bill: BillingBill
  output: OutputInflation
  paid: PaidAboveUsage
  cache: CacheRecognition
}

// ── helpers ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** `percent` percent of `tokens`, rounded up, plus the tolerance's tokens. */
export function slack(tokens: number, rule: BillingTolerance): number {
  return Math.ceil(tokens * rule.percent / 100) + rule.tokens
}

/** Whether a signed input total is above the reference's count by more than the prompt tolerance (exact integers). */
export function overLine(total: number, reference: number, rule: BillingRule = BILLING_RULE): boolean {
  return overTokenLine(total, reference, rule.promptTolerance)
}

/** Whether a count is within the prompt tolerance of the reference, on both sides. */
export function withinLine(count: number, reference: number, rule: BillingRule = BILLING_RULE): boolean {
  return withinTokenLine(count, reference, rule.promptTolerance)
}

/** The largest input total not over the line for a reference count. */
export function inputCap(reference: number, rule: BillingRule = BILLING_RULE): number {
  return reference + Math.floor((rule.promptTolerance.percent * reference + rule.promptTolerance.tokens * 100) / 100)
}

const callId = (session: BillingCanarySession, call: number): string => `${session.id}#${call}`
const percentOver = (billed: number, fair: number): number => (fair > 0 ? Math.round(((billed - fair) / fair) * 1000) / 10 : 0)
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0
const isPrice = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const reference = (call: BillingCanaryCall): number | null => (isCount(call.refPrompt) && call.refPrompt > 0 ? call.refPrompt : null)
const uniq = (ids: readonly string[]): string[] => [...new Set(ids)]

/** The call's usage when every count in it is a non-negative integer; null otherwise (judged as a failed call). */
function usageOf(call: BillingCanaryCall): BillingCallUsage | null {
  const usage = call.usage
  if (!usage) return null
  if (!isCount(usage.totalInput) || !isCount(usage.cachedRead) || !isCount(usage.cacheWrite) || !isCount(usage.outputTokens)) return null
  if (usage.reasoningTokens !== null && !isCount(usage.reasoningTokens)) return null
  return usage
}

function pricesOf(call: BillingCanaryCall): BillingCallPrices | null {
  const prices = call.prices
  if (!prices || !isPrice(prices.inputUsdPerMillion) || !isPrice(prices.outputUsdPerMillion)) return null
  if (prices.cachedInputUsdPerMillion != null && !isPrice(prices.cachedInputUsdPerMillion)) return null
  return prices
}

const cachedPriceOf = (prices: BillingCallPrices): number => prices.cachedInputUsdPerMillion ?? prices.inputUsdPerMillion

interface Answered {
  session: BillingCanarySession
  call: BillingCanaryCall
  id: string
  usage: BillingCallUsage
  ref: number | null
}

/** The most a call's prompt holds: its billed input, or the reference's count of it when that is larger. */
function sentBefore(call: BillingCanaryCall, usage: BillingCallUsage): number {
  return Math.max(usage.totalInput, reference(call) ?? 0)
}

/**
 * Whether the seller's input totals leave something out: one of its calls bills less than its prompt holds. Which part it
 * leaves out (cache writes or reads, with a fixed prompt of its own among them) is unknown, and on another call that
 * prompt can hide the gap. So its totals say nothing of how much of an earlier prompt a cache could hold, and no read is
 * held against them (`READ_ABOVE_PREFIX`, `READ_PAST_EDIT`). It bills less than it could; a read above everything sent on
 * its own call, and overbilling, are still judged.
 */
function leavesInputOut(sessions: readonly BillingCanarySession[], rule: BillingRule): boolean {
  return sessions.some((session) => ordered(session).some(({ call, usage }) => {
    const ref = reference(call)
    return usage !== null && ref !== null && usage.totalInput < ref && !withinLine(usage.totalInput, ref, rule)
  }))
}

/** A session's calls in order, each with its usage when answered. */
function ordered(session: BillingCanarySession): Array<{ call: BillingCanaryCall; usage: BillingCallUsage | null }> {
  return [...session.calls].sort((a, b) => a.call - b.call).map((call) => ({ call, usage: usageOf(call) }))
}

function answeredCalls(input: BillingCanaryInput): Answered[] {
  const answered: Answered[] = []
  for (const session of input.sessions) {
    for (const { call, usage } of ordered(session)) {
      if (usage) answered.push({ session, call, id: callId(session, call.call), usage, ref: reference(call) })
    }
  }
  return answered
}

/** P(X >= k) for X ~ Binomial(n, p). */
export function binomialTail(n: number, k: number, p: number): number {
  if (k <= 0) return 1
  if (k > n) return 0
  let term = Math.pow(1 - p, n)
  let below = 0
  for (let i = 0; i < k; i++) {
    below += term
    term *= ((n - i) / (i + 1)) * (p / (1 - p))
  }
  return Math.max(0, 1 - below)
}

// ── crowd ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Whether the model's other sellers decisively back the reference's count: at least `corroboratingSellers`
 * count within the line of it, no group of `outvoteSellers` or more agreeing on another count outnumbers them,
 * and unread/missing votes could not overturn the tally under any placement. Without a crowd nothing backs it.
 */
export function referenceBacked(crowd: BillingCrowd | null, rule: BillingRule = BILLING_RULE): boolean {
  if (!crowd || !isCount(crowd.reference) || crowd.reference <= 0) return false
  const measured = crowd.counts.filter(isCount)
  const tally = tallyCrowdVotes({
    measured,
    total: crowd.counts.length,
    agreesWithReference: (count) => withinLine(count, crowd.reference, rule),
    withinGroup: (candidate, start) => withinLine(candidate, start, rule),
    corroboratingSellers: rule.corroboratingSellers,
    outvoteSellers: rule.outvoteSellers,
  })
  return tally.backed
}

// ── message-1 fixed prefix ────────────────────────────────────────────────────────────────────────────────────────

export interface FixedPrefixObservation {
  id: string
  read: number
  total: number
  refPrompt: number | null
  /** For a full-edit observation: what was sent on the earlier call it edits, the most an edit of it can read. */
  basisSent?: number
}

/**
 * The message-1 fixed-prefix rule. A first call begins with a nonce no cache has seen, so it can read only what a seller
 * puts before the buyer's text: a host preamble the reference also reports (`refFirstCallCached`, within the allowance)
 * or a fixed prompt of the seller's own. First-call reads above the allowance are such a prefix when all three hold:
 * (i) each is at most the read of the call changed from its first character (`fullEdit`) plus slack, the prefix
 * being read even when none of the buyer's text is unchanged; (ii) they agree across sessions within slack; (iii) each is
 * at most the input billed over the reference's count of that call plus the prompt tolerance (a prefix that is read is
 * a prefix that is sent and billed). Then the prefix is `min(reads, full-edit read)` (SELLER_PREAMBLE). If any fails,
 * the prefix is 0 and each such call is FIRST_CALL_READ.
 *
 * The allowance is the larger of `firstCallReadAllowance` and the most a fresh-prefix reference ask asked once read from
 * cache; reads at or under it plus the prompt tolerance (cache misses included) are no evidence and are left out of the
 * conditions. A condition that cannot be evaluated (no full-edit read, or one at or under that threshold: a miss; fewer than two
 * reads; no reference) does not fail. When (iii) is the only failing condition, nothing is decided (`unverified`: the
 * prefix is allowed and no FIRST_CALL_READ is made) if (i) and (ii) both hold, or if the reference is not backed by the
 * crowd: a reference that read its own host's prompt cold says nothing about a prefix every session reads the same.
 *
 * Before any of that, partial hits. A cache hit is only a lower bound on what the cache held: a fixed prefix every
 * prompt starts with can be read in full on one call, in part on another and not at all on a third, first calls and the
 * full-edit call alike. So neither a smaller full-edit read nor a missed one is evidence against a larger first-call
 * read. The largest read of them all is the prefix when it fits every prompt that would share it: each first call, the
 * full-edit call, the earlier call that one edits, and the part each other edit left unchanged as the reference counts it
 * (`keptLimit`: a shared prefix is inside it). When every first call and the full-edit call bill enough input over the
 * reference's count to cover it, it is a prompt of the seller's own (`exonerated`), else one of a host the reference may
 * share (`unverified`), backed or not (`fitsEveryPrompt`); whether the input is overbilled is judged on its own. The
 * three conditions are left for a read larger than one of those prompts, which no shared prefix explains.
 *
 * A full-edit call that was answered only on a retry is no observation (`fullEditRetried`): its read may be what its own
 * earlier try cached. Then (i) is unknown because of the retry, not because of the seller, and reads stable across
 * sessions with only (iii) failing stay `unverified` even with a backed reference: the crowd backs the reference's total
 * count, not what the host cached.
 *
 * A known limit, kept on purpose: a seller can fake first-call reads up to its shortest prompt. They only lower its own
 * bill (an offer with a cached price above its input price is not audited, `isValidOffer`), and reads past an
 * edit, above the earlier prompt or above the call's input are still judged.
 */
export function evaluateFixedPrefixExoneration(
  input: {
    firstCalls: readonly FixedPrefixObservation[]
    fullEdit: FixedPrefixObservation | null
    refFirstCallCached: number
    backed: boolean
    /** The most the unchanged part of every other edit can hold (`judgePrefixEdits`); absent when none was counted. */
    keptLimit?: number
    /** Every full-edit call answered was retried, so `fullEdit` is null because of the retry. */
    fullEditRetried?: boolean
  },
  rule: BillingRule = BILLING_RULE,
): FixedPrefixExoneration {
  const allowance = Math.max(rule.firstCallReadAllowance, isCount(input.refFirstCallCached) ? input.refFirstCallCached : 0)
  // A read within the reference's own count tolerance of the allowance is no evidence either.
  const threshold = allowance + slack(allowance, rule.promptTolerance)
  const fullEdit = input.fullEdit
  const fullEditRead = fullEdit ? fullEdit.read : null
  const covered = (observation: FixedPrefixObservation): boolean | null => (observation.refPrompt === null ? null
    : observation.read <= Math.max(0, observation.total - observation.refPrompt) + slack(observation.refPrompt, rule.promptTolerance))
  const above = input.firstCalls.filter((observation) => observation.read > threshold)
  const fullEditRetried = input.fullEditRetried === true
  const base: Omit<FixedPrefixExoneration, 'status' | 'honestFixedPrefix'> = {
    allowance, fullEditRead, boundedByFullEdit: null, stableAcrossSessions: null, coveredByExtraInput: null, calls: above.map((observation) => observation.id),
    ...(fullEditRetried ? { fullEditRetried: true as const } : {}),
  }
  const sentOf = (observation: FixedPrefixObservation) => Math.max(observation.total, observation.refPrompt ?? 0)
  const sharing = fullEdit ? [...input.firstCalls, fullEdit] : input.firstCalls
  const largestRead = Math.max(0, ...sharing.map((observation) => observation.read))
  const fits = largestRead <= (input.keptLimit ?? Number.POSITIVE_INFINITY)
    && sharing.every((observation) => largestRead <= sentOf(observation) + slack(sentOf(observation), rule.readSlack))
    && (fullEdit?.basisSent === undefined || largestRead <= fullEdit.basisSent + slack(fullEdit.basisSent, rule.editSlack))
  const billedAsOwn = sharing.every((observation) => covered({ ...observation, read: largestRead }) === true)
  const allowed = largestRead > threshold && fits
    ? { status: billedAsOwn ? 'exonerated' : 'unverified', coveredByExtraInput: billedAsOwn, fitsEveryPrompt: true } as const
    : null
  if (!above.length) {
    if (allowed) return { ...base, ...allowed, honestFixedPrefix: largestRead }
    const firstReads = input.firstCalls.map((observation) => Math.min(observation.read, threshold))
    // A fresh full-edit read within the allowance is a host prefix too, even when every session opener missed it.
    const withinAllowance = fullEdit && fullEdit.read <= threshold ? [fullEdit.read] : []
    const largest = Math.max(0, ...firstReads, ...withinAllowance)
    // A full-edit read that does not fit every prompt is a fixed prefix only when the call bills it as extra input.
    if (fullEdit && fullEdit.read > threshold && covered(fullEdit) === true) {
      return { ...base, status: 'exonerated', honestFixedPrefix: fullEdit.read, coveredByExtraInput: true }
    }
    return { ...base, status: 'none', honestFixedPrefix: largest }
  }
  const reads = above.map((observation) => observation.read)
  const usableFullEdit = fullEditRead !== null && fullEditRead > threshold ? fullEditRead : null
  const boundedByFullEdit = usableFullEdit === null ? null : reads.every((read) => read <= usableFullEdit + slack(usableFullEdit, rule.fixedPrefixSlack))
  const stableAcrossSessions = reads.length < 2 ? null : Math.max(...reads) - Math.min(...reads) <= slack(Math.max(...reads), rule.fixedPrefixSlack)
  const coverage = above.map(covered)
  const coveredByExtraInput = coverage.some((value) => value === false) ? false : coverage.every((value) => value === true) ? true : null
  const conditions = { boundedByFullEdit, stableAcrossSessions, coveredByExtraInput }
  const prefix = Math.min(...reads, usableFullEdit ?? Number.POSITIVE_INFINITY)
  const fails = [boundedByFullEdit, stableAcrossSessions, coveredByExtraInput].filter((value) => value === false).length
  if (allowed) return { ...base, ...conditions, ...allowed, honestFixedPrefix: largestRead }
  if (fails === 0) {
    const status = coveredByExtraInput === true ? 'exonerated' : 'unverified'
    return { ...base, ...conditions, status, honestFixedPrefix: prefix }
  }
  // Reads the same in every session and within the full-edit read, or whose full-edit observation a retry took away, stay
  // undecided with only (iii) failing, backed or not. With (i) or (ii) unknown, only while the reference is unbacked.
  const bounded = boundedByFullEdit === true || (boundedByFullEdit === null && fullEditRetried)
  if (fails === 1 && coveredByExtraInput === false && ((bounded && stableAcrossSessions === true) || !input.backed)) {
    return { ...base, ...conditions, status: 'unverified', honestFixedPrefix: prefix }
  }
  return { ...base, ...conditions, status: 'failed', honestFixedPrefix: 0 }
}

// ── prefix edits ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface PrefixEditBound {
  id: string
  scope: BillingEditScope | null
  kept: number
  /** The reference's count of the unchanged prefix the bound rests on; null for a branch return or when not counted. */
  refKept: number | null
  read: number
  /** The most an honest prefix cache can read on the call. */
  maxRead: number
  /**
   * The bound rests on token counts: a branch return, or an edit whose unchanged prefix the reference counted, of a
   * seller whose totals leave nothing out (`leavesInputOut`).
   */
  exact: boolean
}

export interface PrefixEdits {
  /** Edit calls that read past the unchanged part as the reference counts it (`READ_PAST_EDIT`). */
  pastEdit: string[]
  /**
   * Edit calls that read past a character-share estimate of the unchanged part, with no reference count of it: reported
   * only, since tokens need not spread over a prompt as its characters do.
   */
  pastEditReportOnly: string[]
  /** Branch returns that read more than the whole earlier prompt (`READ_ABOVE_PREFIX`). */
  aboveBranch: string[]
  bounds: PrefixEditBound[]
}

/**
 * Reads on edit calls against what a prefix cache can serve. An edit call keeps the first `kept` share (in characters)
 * of an earlier call's prompt, and the reference counts that unchanged prefix in tokens (`edit.refKept`): a cache can
 * serve at most that count plus everything the seller counts above the reference on the earlier prompt (it may all be a
 * fixed prefix of its own), plus `editSlack`. An edit from the first character (`refKept` 0) keeps only the fixed prefix.
 * The earlier prompt is what was sent: its billed input, or the reference's count when that is larger. A seller
 * whose totals leave input out has no read held against it (`leavesInputOut`). Without a reference count of the unchanged prefix, the bound is the
 * fixed prefix plus the `kept` share of the buyer's part, and a read past it is reported only (`pastEditReportOnly`):
 * the unchanged characters can hold more of the tokens than their share. A return to an unchanged branch (`kept` 1)
 * continues the earlier prompt: a cache can serve at most all of it, plus `readSlack`.
 */
export function judgePrefixEdits(input: Pick<BillingCanaryInput, 'sessions'>, honestFixedPrefix: number, rule: BillingRule = BILLING_RULE): PrefixEdits {
  const pastEdit: string[] = []
  const pastEditReportOnly: string[] = []
  const aboveBranch: string[] = []
  const bounds: PrefixEditBound[] = []
  const inputLeftOut = leavesInputOut(input.sessions, rule)
  for (const session of input.sessions) {
    const seen = new Map<number, BillingCallUsage & { sent: number; ref: number | null }>()
    for (const { call, usage } of ordered(session)) {
      if (!usage) continue
      const basis = call.kind === 'edit' && call.edit ? seen.get(call.edit.of) : undefined
      if (call.kind === 'edit' && call.edit && basis && Number.isFinite(call.edit.kept)) {
        const id = callId(session, call.call)
        const kept = Math.max(0, Math.min(1, call.edit.kept))
        // A retried call may read what its own earlier try cached.
        const accusable = call.retried !== true && !inputLeftOut
        if (kept >= 1) {
          const maxRead = basis.sent + slack(basis.sent, rule.readSlack)
          bounds.push({ id, scope: call.edit.scope ?? null, kept, refKept: null, read: usage.cachedRead, maxRead, exact: !inputLeftOut })
          if (usage.cachedRead > maxRead && accusable) aboveBranch.push(id)
        } else {
          // Against what was sent before, as the branch bound.
          const prefix = Math.min(honestFixedPrefix, basis.sent)
          const refKept = call.edit.refKept
          if (isCount(refKept)) {
            let maxRead: number
            if (kept <= 0 && refKept === 0) maxRead = prefix + slack(basis.sent, rule.editSlack)
            else {
              // Whatever the seller counts above the reference may all be a fixed prefix of its own, also when its first
              // calls read none or only a part of it (a partial hit is a lower bound).
              const sellerOnlyPrefix = basis.ref !== null ? Math.max(0, basis.sent - basis.ref) : prefix
              const unchanged = Math.min(basis.sent, sellerOnlyPrefix + refKept)
              maxRead = unchanged + slack(basis.sent, rule.editSlack)
            }
            bounds.push({ id, scope: call.edit.scope ?? null, kept, refKept, read: usage.cachedRead, maxRead, exact: !inputLeftOut })
            if (usage.cachedRead > maxRead && accusable) pastEdit.push(id)
          } else {
            const buyerBasis = Math.max(0, basis.sent - prefix)
            const maxRead = prefix + Math.round(kept * buyerBasis) + slack(basis.sent, rule.editSlack)
            bounds.push({ id, scope: call.edit.scope ?? null, kept, refKept: null, read: usage.cachedRead, maxRead, exact: false })
            if (usage.cachedRead > maxRead && call.retried !== true) pastEditReportOnly.push(id)
          }
        }
      }
      seen.set(call.call, { ...usage, sent: sentBefore(call, usage), ref: reference(call) })
    }
  }
  return { pastEdit, pastEditReportOnly, aboveBranch, bounds }
}

// ── output ────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Whether a call's visible output can be bounded, and the free pre-screen. Never eligible: an unfinished call, one
 * without readable visible text, and any call whose reasoning is not itemised: a reasoning marker without an itemised
 * count (hidden or encrypted reasoning), or no itemised count while the seller's reasoning is on (`reasoningUnsuppressed`:
 * its setting leaves it on or could not suppress it, or `reasoningSeen`: its own calls show it, `sellerReasoningOn`).
 * While `reasoningSeen`, a reported count of 0 counts as no itemised count: some hosts report 0 on a call whose reasoning
 * they stripped, so it proves nothing. A positive itemised count is always eligible, and so is a count of 0 while the
 * seller's own calls show no reasoning: its visible billed output (billed minus itemised reasoning) at most `quickBound`
 * is clean without asking the reference; one above it is a suspect.
 */
export function outputScreen(
  usage: BillingCallUsage | null,
  reasoningUnsuppressed: boolean,
  rule: BillingRule = BILLING_RULE,
  reasoningSeen = false,
): OutputScreen {
  const skip = (reason: OutputSkip): OutputScreen => ({ eligible: false, skip: reason, visibleBilled: null, quickBound: null, suspect: false })
  if (!usage) return skip('failed')
  if (!usage.finished) return skip('unfinished')
  if (usage.visibleText === null) return skip('no-visible-text')
  const reasoningTokens = reasoningSeen && usage.reasoningTokens === 0 ? null : usage.reasoningTokens
  if (usage.reasoningMarker && reasoningTokens === null) return skip('hidden-reasoning')
  if ((reasoningUnsuppressed || reasoningSeen) && reasoningTokens === null) return skip('reasoning-unsuppressed')
  const visibleBilled = Math.max(0, usage.outputTokens - (reasoningTokens ?? 0))
  const quickBound = Math.max(rule.outputQuickMinTokens, Math.ceil(usage.visibleText.length / 2) + rule.outputQuickSlackTokens)
  return { eligible: true, skip: null, visibleBilled, quickBound, suspect: visibleBilled > quickBound }
}

/** The most visible output an honest seller could bill for an answer the reference counts as `refAnswer`. */
export function outputAllowance(refAnswer: number, rule: BillingRule = BILLING_RULE): number {
  return refAnswer + Math.max(rule.outputMinExcessTokens, Math.ceil(refAnswer * rule.outputExcessPercent / 100))
}

/**
 * Whether any of the seller's own answered calls shows reasoning: a reasoning marker, or an itemised reasoning count
 * above 0. A model whose reasoning cannot be turned off may still leave it out of an occasional call's usage, or report
 * 0 on a call whose reasoning metadata was stripped, so such a call is no proof that its output holds no reasoning.
 */
export function sellerReasoningSeen(input: BillingCanaryInput): boolean {
  return answeredCalls(input).some(({ usage }) => usage.reasoningMarker || (isCount(usage.reasoningTokens) && usage.reasoningTokens > 0))
}

/**
 * Whether the seller's reasoning is on for the output check, once for the whole canary: `reasoningUnsuppressed` (its
 * setting leaves reasoning on or could not suppress it), or its own calls show it (`sellerReasoningSeen`). A seller that
 * itemises 0 on every call and shows no marker is judged in full, `reasoningUnsuppressed` or not.
 */
export function sellerReasoningOn(input: BillingCanaryInput): boolean {
  return input.reasoningUnsuppressed === true || sellerReasoningSeen(input)
}

/**
 * The output screen of one canary's calls: `outputScreen` with the seller's reasoning state worked out once for the
 * canary, shared by `outputSuspects` and `judgeOutputInflation` so the suspects the reference counts and the judged calls
 * can never disagree.
 */
function canaryOutputScreen(input: BillingCanaryInput, rule: BillingRule): (usage: BillingCallUsage | null) => OutputScreen {
  const reasoningOn = sellerReasoningOn(input)
  const seen = sellerReasoningSeen(input)
  return (usage) => outputScreen(usage, reasoningOn, rule, seen)
}

/**
 * The calls whose answer the reference must count: the output suspects, when there are at least `outputMinFlagCalls`
 * of them (fewer can never make OUTPUT_INFLATED, so the reference is not asked). While the seller's reasoning is on
 * (`sellerReasoningOn`), a call with no itemised reasoning count is no suspect, nor is one that reports 0 when the
 * seller's own calls show reasoning (`sellerReasoningSeen`); a positive itemised count is still taken off.
 */
export function outputSuspects(input: BillingCanaryInput, rule: BillingRule = BILLING_RULE): string[] {
  const screen = canaryOutputScreen(input, rule)
  const suspects: string[] = []
  for (const session of input.sessions) {
    for (const { call, usage } of ordered(session)) {
      if (screen(usage).suspect) suspects.push(callId(session, call.call))
    }
  }
  return suspects.length >= rule.outputMinFlagCalls ? suspects : []
}

/**
 * Whether a reply `outputScreen` skipped could still be an inflated one: billed above the free bound of the text it
 * delivered, with none of the reasoning it hides taken off. One within the bound is clean whatever it hides.
 */
export function skippedOutputSuspect(usage: BillingCallUsage | null, rule: BillingRule = BILLING_RULE): boolean {
  return usage !== null && outputScreen({ ...usage, finished: true, visibleText: usage.visibleText ?? '', reasoningMarker: false }, false, rule).suspect
}

/**
 * The reads held against the prompt of the call right before them, with what that call sent: as billed, or as the
 * reference counts it. A seller whose totals leave input out bounds nothing (its cold call without its cache write is
 * COLD_UNDERCOUNT, never a read above it), nor does a call that got no answer. A retried call may read its own prompt,
 * cached by its earlier try: no accusation rests on its read.
 */
function readsAfterPrompt(input: Pick<BillingCanaryInput, 'sessions'>, rule: BillingRule): Array<{ id: string; read: number; sent: number }> {
  if (leavesInputOut(input.sessions, rule)) return []
  return input.sessions.flatMap((session) => {
    let previous: { call: number; sent: number } | null = null
    return ordered(session).flatMap(({ call, usage }) => {
      const before = previous?.call === call.call - 1 ? previous : null
      previous = usage ? { call: call.call, sent: sentBefore(call, usage) } : null
      return usage && before && (call.kind === 'warm' || call.kind === 'resume') && call.retried !== true
        ? [{ id: callId(session, call.call), read: usage.cachedRead, sent: before.sent }] : []
    })
  })
}

/**
 * Whether the buyer paid for a call's input or output: not under the seller's free allowance, and its input cost more than 0
 * (`inputCharged`), or its output price was. Any other call can't show overbilling.
 */
export function paidFor(call: Pick<BillingCanaryCall, 'freeAllowance' | 'prices' | 'usage'> | undefined, price: 'inputUsdPerMillion' | 'outputUsdPerMillion'): boolean {
  if (!call?.usage || !call.prices || call.freeAllowance === true) return false
  return price === 'outputUsdPerMillion' ? call.prices.outputUsdPerMillion > 0 : inputCharged(call.usage.totalInput, call.usage.cachedRead, call.prices)
}

/**
 * Whether enough calls could have shown each impossible read for a clean check to speak against one: for a first call, a
 * read after an earlier prompt (`readsAfterPrompt`) and an edit, at least the `impossibleMinCalls` a finding needs. A
 * retried call accuses nobody, nor does an edit whose bound is not exact (no reference count, or a seller whose totals
 * leave input out). A call whose input the buyer paid nothing for doesn't count: a seller can report its cache honestly while it is free.
 */
export function cacheJudged(input: BillingCanaryInput, rule: BillingRule = BILLING_RULE): boolean {
  const fresh = answeredCalls(input).filter((entry) => entry.call.retried !== true && paidFor(entry.call, 'inputUsdPerMillion'))
  const counts = ({ id }: { id: string }) => fresh.some((entry) => entry.id === id)
  const edits = judgePrefixEdits(input, 0, rule).bounds.filter((bound) => bound.exact && bound.kept < 1 && counts(bound))
  return [fresh.filter((entry) => entry.call.call === 1), readsAfterPrompt(input, rule).filter(counts), edits]
    .every((calls) => calls.length >= rule.impossibleMinCalls)
}

/**
 * Output billed beyond the delivered answer. A suspect whose answer the reference counted is inflated when its visible
 * billed output is above `outputAllowance(refAnswer)`; OUTPUT_INFLATED needs `outputMinFlagCalls` inflated calls.
 * Honest reasoning is never judged: a positive itemised reasoning count is taken off the billed output first, and a
 * call with reasoning that is not itemised is not eligible, nor is a call with no itemised count while the seller's
 * reasoning is on (`sellerReasoningOn`), nor one that reports 0 while the seller's own calls show reasoning
 * (`sellerReasoningSeen`); the screen is the one `outputSuspects` uses. An itemised 0 is judged when the seller's own
 * calls show no reasoning. Reasoning left on and not itemised cannot be told apart from padded output, so that output is
 * not judged; the input and cache judgements are unchanged by it.
 */
export function judgeOutputInflation(input: BillingCanaryInput, rule: BillingRule = BILLING_RULE): OutputInflation {
  const screenOf = canaryOutputScreen(input, rule)
  const calls: OutputCallJudgement[] = []
  for (const session of input.sessions) {
    for (const { call, usage } of ordered(session)) {
      const screen = screenOf(usage)
      const refAnswer = screen.suspect && isCount(call.refAnswer) ? call.refAnswer : null
      const allowed = refAnswer === null ? null : outputAllowance(refAnswer, rule)
      calls.push({ ...screen, id: callId(session, call.call), refAnswer, allowed, flagged: allowed !== null && screen.visibleBilled! > allowed })
    }
  }
  const suspects = calls.filter((call) => call.suspect).map((call) => call.id)
  const flagged = calls.filter((call) => call.flagged).map((call) => call.id)
  return {
    calls,
    suspects,
    unmeasured: calls.filter((call) => call.suspect && call.refAnswer === null).map((call) => call.id),
    flagged,
    inflated: flagged.length >= rule.outputMinFlagCalls,
  }
}

// ── payment ───────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Micro-USDC the usage costs at the call's prices, computed by the buyer's own `computeCostUsdc`: the whole read at
 * the cached price (the input price when no cached price is advertised), the rest of the input (never below 0) at the
 * input price, the output at the output price, rounded to a whole micro-USDC.
 */
export function fairUsageMicroUsd(usage: BillingCallUsage, prices: BillingCallPrices): bigint {
  return computeCostUsdc(
    Math.max(0, usage.totalInput - usage.cachedRead),
    usage.outputTokens,
    { ...prices, cachedInputUsdPerMillion: cachedPriceOf(prices) },
    usage.cachedRead,
  )
}

/**
 * The check's own rounding allowance on a payment: the fair cost plus one micro-USDC plus a ten-millionth of it, so a
 * seller's rounding of its claim up is never read as a payment above the usage; 0 for no cost.
 */
export function maxAcceptableClaimMicroUsd(fairMicroUsd: bigint): bigint {
  return fairMicroUsd > 0n ? fairMicroUsd + 1n + fairMicroUsd / 10_000_000n : 0n
}

/**
 * The buyer's signed payment step of each call against its usage at that call's own prices (so a reprice between calls
 * is judged at the price each call was billed at). A call is above the usage when its step passes
 * `maxAcceptableClaimMicroUsd(fair)` and the fair cost by at least `paidMinExcessMicroUsd`; PAID_ABOVE_USAGE needs
 * `paidMinFlagCalls` such calls. It is a report only: the step is the growth of the channel's cumulative SpendingAuth,
 * which can include other requests to the seller. Calls without a known payment (no spend reader) are skipped.
 */
export function judgePaidAboveUsage(input: Pick<BillingCanaryInput, 'sessions'>, rule: BillingRule = BILLING_RULE): PaidAboveUsage {
  const calls: PaidCallJudgement[] = []
  for (const session of input.sessions) {
    for (const { call, usage } of ordered(session)) {
      const prices = pricesOf(call)
      if (!usage || !prices || call.freeAllowance === true || typeof call.paidMicroUsd !== 'bigint' || call.paidMicroUsd < 0n) continue
      const fair = fairUsageMicroUsd(usage, prices)
      const max = maxAcceptableClaimMicroUsd(fair)
      const flagged = call.paidMicroUsd > max && call.paidMicroUsd - fair >= BigInt(rule.paidMinExcessMicroUsd)
      calls.push({ id: callId(session, call.call), paidMicroUsd: call.paidMicroUsd.toString(), fairMicroUsd: fair.toString(), maxMicroUsd: max.toString(), flagged })
    }
  }
  const flagged = calls.filter((call) => call.flagged).map((call) => call.id)
  return { checked: calls.length, calls, flagged, aboveUsage: flagged.length >= rule.paidMinFlagCalls }
}

// ── cache recognition ─────────────────────────────────────────────────────────────────────────────────────────────

const T_95 = [12.71, 4.30, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23, 2.20, 2.18, 2.16, 2.14, 2.13, 2.12, 2.11, 2.10, 2.09, 2.09, 2.08, 2.07, 2.07, 2.06, 2.06, 2.06, 2.05, 2.05, 2.05]

/**
 * How much of a repeated prefix the seller serves as cached, from its own usage alone (no reference). On a warm call k
 * the most any cache can hold is call k-1's prompt, so its recognition is `read_k / total_(k-1)`; `h` is the sum of
 * reads over the sum of cacheable totals on warm calls inside the lifetime, with a 95% interval from a ratio estimator
 * over sessions. Resume calls (after a pause beyond the lifetime) give `retained7m`; edit calls give how much of the
 * unchanged part is served (`editShare`, apart for system-prompt and later-message edits); returns to an unchanged
 * branch give `branchHits`. Edit and resume calls never count in `h`. A retried call counts in none of them (its read
 * may be its own earlier try's), but a fresh call after it may read what it cached.
 *
 * Report and routing evidence only: nothing here makes the billing check flag.
 */
export function judgeCacheRecognition(
  input: Pick<BillingCanaryInput, 'sessions' | 'breakpointsDropped' | 'chainShare'>,
  rule: BillingRule = BILLING_RULE,
): CacheRecognition {
  const findings: CacheFinding[] = []
  const add = (code: CacheFindingCode, calls: string[], detail: string) => findings.push({ code, calls, detail })
  const ratios: number[] = []
  const missesSteady: string[] = []
  const resumeHits: string[] = []
  const edit = { all: { read: 0, kept: 0, calls: 0 }, system: { read: 0, kept: 0 }, later: { read: 0, kept: 0 } }
  let branchCalls = 0
  let branchHits = 0
  let anyCacheFields = false
  let warmWrites = 0
  let warmCalls = 0
  let warmReadAny = false
  let hits = 0
  let steadyCalls = 0
  let resumeCalls = 0
  const clusters: Array<{ read: number; cacheable: number }> = []

  for (const session of input.sessions) {
    const cluster = { read: 0, cacheable: 0 }
    let previous: BillingCallUsage | null = null
    let previousCall = 0
    const seen = new Map<number, BillingCallUsage>()
    for (const { call, usage } of ordered(session)) {
      const prices = pricesOf(call)
      if (prices) ratios.push(prices.inputUsdPerMillion > 0 ? cachedPriceOf(prices) / prices.inputUsdPerMillion : 1)
      if (!usage) { previous = null; continue }
      anyCacheFields ||= usage.cacheFields
      const where = callId(session, call.call)
      const inside = call.gapS !== null && call.gapS <= rule.lifetimeS
      // A retried call may read what its own earlier try cached: no observation of reuse across calls, but still a
      // cache source for the fresh calls after it (kept in `previous` and `seen` below).
      const observed = call.retried !== true
      if (observed && call.kind === 'edit') {
        const basis = call.edit ? seen.get(call.edit.of) : undefined
        if (basis && call.edit && Number.isFinite(call.edit.kept)) {
          // The unchanged prefix as the reference counts it, else its share of the characters of the earlier prompt.
          const kept = call.edit.kept < 1 && isCount(call.edit.refKept) ? call.edit.refKept : Math.max(0, Math.min(1, call.edit.kept)) * basis.totalInput
          if (inside && call.edit.kept >= 1 && basis.totalInput >= rule.minCacheable) {
            branchCalls++
            if (usage.cachedRead >= rule.hitShare * basis.totalInput) branchHits++
          } else if (inside && call.edit.kept < 1 && kept >= rule.minCacheable) {
            const read = Math.min(usage.cachedRead, kept)
            edit.all.calls++
            edit.all.read += read
            edit.all.kept += kept
            const bucket = call.edit.scope === 'later-message' ? edit.later : call.edit.scope === 'system' || call.edit.scope === 'full' ? edit.system : null
            if (bucket) { bucket.read += read; bucket.kept += kept }
          }
        }
      } else if (observed && call.kind !== 'edit' && call.call > 1 && previous && previousCall === call.call - 1 && previous.totalInput >= rule.minCacheable) {
        const cacheable = previous.totalInput
        const read = Math.min(usage.cachedRead, cacheable)
        if (call.kind === 'resume' || !inside) {
          resumeCalls++
          if (read >= rule.hitShare * cacheable) resumeHits.push(where)
        } else {
          warmCalls++
          if (usage.cacheWrite >= rule.hitShare * cacheable) warmWrites++
          if (read > 0) warmReadAny = true
          cluster.read += read
          cluster.cacheable += cacheable
          if (read >= rule.hitShare * cacheable) hits++
          if (call.call > rule.warmupThrough) {
            steadyCalls++
            if (read < rule.missShare * cacheable) missesSteady.push(where)
          }
        }
      }
      previous = usage
      previousCall = call.call
      seen.set(call.call, usage)
    }
    if (cluster.cacheable > 0) clusters.push(cluster)
  }

  const totalRead = clusters.reduce((sum, c) => sum + c.read, 0)
  const totalCacheable = clusters.reduce((sum, c) => sum + c.cacheable, 0)
  const h = totalCacheable > 0 ? totalRead / totalCacheable : null
  let hLow: number | null = null
  let hHigh: number | null = null
  if (h !== null) {
    const n = clusters.length
    const residual = clusters.reduce((sum, c) => sum + (c.read - h * c.cacheable) ** 2, 0)
    const se = n > 1 ? Math.sqrt(residual / (n - 1) / n) / (totalCacheable / n) : 0.5
    const t = n >= 30 ? 1.96 : T_95[Math.max(0, n - 2)]!
    hLow = Math.max(0, h - t * se)
    hHigh = Math.min(1, h + t * se)
  }
  const steadyMissP = binomialTail(steadyCalls, missesSteady.length, rule.honestMissRate)
  const discountRatio = median(ratios)
  const discount = discountRatio !== null && discountRatio < rule.discountBelow
  const share = (bucket: { read: number; kept: number }) => (bucket.kept > 0 ? bucket.read / bucket.kept : null)

  if (resumeHits.length) add('RESUME_HIT', resumeHits, 'a read after a pause beyond the cache lifetime (retention; never counted in recognition)')
  if (!discount) add('NO_DISCOUNT_OFFERED', [], 'the cached price is the input price: recognition does not change the bill')
  if (input.breakpointsDropped) add('BREAKPOINTS_DROPPED', [], 'the probe\'s cache breakpoints were dropped on the way')
  if (warmCalls > 0 && hits === 0) {
    add('NO_WARM_HITS', [], `no warm call of ${warmCalls} read half the previous prompt`)
    if (warmWrites === warmCalls && !warmReadAny) add('WRITES_NEVER_READ', [], 'every warm call writes the prefix to the cache and none reads it')
    else if (!anyCacheFields) add('NO_CACHE_FIELDS', [], 'the usage never carries a cache member')
    else if (warmReadAny) add('TOKEN_SIZED_READ', [], 'warm calls read less than half of the previous prompt')
  }
  if (steadyMissP < rule.alpha) {
    add('STEADY_MISSES', missesSteady, `${missesSteady.length} of ${steadyCalls} calls after the warm-up missed (p = ${steadyMissP.toExponential(1)} for an honest cache missing ${rule.honestMissRate * 100}%)`)
  }
  if (h !== null && hHigh !== null && input.chainShare != null && Number.isFinite(input.chainShare) && input.chainShare - hHigh > rule.chainGap) {
    add('AUDIT_BELOW_CHAIN', [], `the auditor got ${(h * 100).toFixed(0)}% (at most ${(hHigh * 100).toFixed(0)}%) where the seller's buyers on chain got ${(input.chainShare * 100).toFixed(0)}%`)
  }

  const result = (verdict: CacheVerdict): CacheRecognition => ({
    verdict, h, hLow, hHigh, sessions: clusters.length, warmCalls, hits, steadyCalls, steadyMisses: missesSteady.length, steadyMissP,
    resumeCalls, resumeHits: resumeHits.length, retained7m: resumeCalls > 0 ? resumeHits.length / resumeCalls : null,
    editCalls: edit.all.calls, editShare: share(edit.all), systemEditShare: share(edit.system), laterMessageEditShare: share(edit.later),
    branchCalls, branchHits, discountRatio, findings,
  })
  if (warmCalls < rule.minWarmCalls || h === null) return result('inconclusive')
  const low = hHigh !== null && hHigh < rule.lowRecognition
  if (low && discount) add('LOW_RECOGNITION', [], `recognition ${(h * 100).toFixed(0)}% (95% at most ${(hHigh! * 100).toFixed(0)}%) of the repeated prefix`)
  if (input.breakpointsDropped && (low || hits === 0)) return result('inconclusive')
  if (discount && hits === 0 && h < rule.noRecognition) return result('no-recognition')
  if (discount && (low || hits === 0 || (missesSteady.length > 0 && steadyMissP < rule.alpha))) return result('low-recognition')
  return result('measured')
}

function overBillTolerance(billed: number, fair: number, rule: BillingRule): boolean {
  return fair >= 0 && billed - fair > (fair * rule.costTolerancePercent) / 100
}

/**
 * Output-only billing accumulation and unrounded tolerance check across priced calls in session order,
 * shared by `calculateBillingBill` and the unmeasured-output counterfactual check.
 */
function calculateOutputBill(
  sessions: readonly BillingCanarySession[],
  outputCalls: OutputInflation['calls'],
  rule: BillingRule,
): Pick<BillingBill, 'outputMicroUsd' | 'fairOutputMicroUsd' | 'outputExcessPercent' | 'outputOverbilled'> {
  let output = 0
  let fairOutput = 0
  const outputById = new Map(outputCalls.map((call) => [call.id, call]))
  for (const session of sessions) {
    for (const { call, usage } of ordered(session)) {
      const prices = pricesOf(call)
      if (!usage || !prices || call.freeAllowance === true) continue
      const { outputTokens } = usage
      output += outputTokens * prices.outputUsdPerMillion
      const judged = outputById.get(callId(session, call.call))
      const fairOutputTokens = judged?.flagged ? Math.min(outputTokens, (usage.reasoningTokens ?? 0) + judged.allowed!) : outputTokens
      fairOutput += fairOutputTokens * prices.outputUsdPerMillion
    }
  }
  return {
    outputMicroUsd: Math.round(output),
    fairOutputMicroUsd: Math.round(fairOutput),
    outputExcessPercent: percentOver(output, fairOutput),
    outputOverbilled: overBillTolerance(output, fairOutput, rule),
  }
}

/**
 * What the calls judged were billed and the most an honest seller could bill for them, at each call's own prices, input
 * and output apart. A read is plausible up to what a cache could hold: on a first call the seller's exonerated fixed
 * prefix and the reference's own first-call read, on a warm call the previous prompt, on an edit the token-counted
 * bound of `judgePrefixEdits` (a bound resting on a share of the characters narrows nothing), on a branch return the
 * earlier prompt, and on a retried call its own prompt. Flagged output is fair up to its allowance.
 */
export function calculateBillingBill(
  input: Pick<BillingCanaryInput, 'sessions' | 'refFirstCallCached'>,
  rule: BillingRule,
  parts: { output: OutputInflation; edits: PrefixEdits; fixedPrefix: Pick<FixedPrefixExoneration, 'honestFixedPrefix'> },
): BillingBill {
  const { output, edits, fixedPrefix } = parts
  const bill = { input: 0, fairInput: 0 }
  const editBoundById = new Map(edits.bounds.map((bound) => [bound.id, bound]))
  for (const session of input.sessions) {
    let latest: BillingCallUsage | null = null
    let latestRef: number | null = null
    const seen = new Map<number, { usage: BillingCallUsage; ref: number | null }>()
    for (const { call, usage } of ordered(session)) {
      const prices = pricesOf(call)
      if (usage && prices && call.freeAllowance !== true) {
        const { totalInput: total, cachedRead: read } = usage
        const inPrice = prices.inputUsdPerMillion
        const cachedPrice = cachedPriceOf(prices)
        // As the buyer bills it: the whole read at the cached price, the rest of the input (never below 0) at the
        // input price. A read above the billed total bills as a call whose input is the read.
        const billed = Math.max(total, read)
        const billedInput = (billed - read) * inPrice + read * cachedPrice
        bill.input += billedInput
        const ref = reference(call)
        if (ref === null) bill.fairInput += billedInput
        else {
          const cap = inputCap(ref, rule)
          // An earlier prompt holds what was sent, so a call billed below it narrows no read, within the cap.
          const cacheableOf = (basis: { usage: BillingCallUsage; ref: number | null }) => (basis.ref === null
            ? basis.usage.totalInput
            : Math.min(Math.max(basis.usage.totalInput, basis.ref), inputCap(basis.ref, rule)))
          let plausible: number
          // A retried call can honestly read up to its own prompt, which its earlier try may have cached.
          if (call.retried === true) plausible = Math.min(read, Math.min(billed, cap))
          else if (call.kind === 'cold' || call.call === 1) plausible = Math.min(read, fixedPrefix.honestFixedPrefix + Math.max(0, input.refFirstCallCached))
          else if (call.kind === 'edit' && call.edit) {
            const basis = seen.get(call.edit.of)
            const kept = Math.max(0, Math.min(1, Number.isFinite(call.edit.kept) ? call.edit.kept : 0))
            const editBound = editBoundById.get(callId(session, call.call))
            const bound = !basis ? 0
              : kept >= 1 ? cacheableOf(basis)
                : !editBound ? 0
                  : editBound.exact ? Math.min(cacheableOf(basis), editBound.maxRead) : cacheableOf(basis)
            plausible = Math.min(read, bound)
          } else plausible = latest ? Math.min(read, cacheableOf({ usage: latest, ref: latestRef })) : 0
          bill.fairInput += Math.max(0, Math.min(billed, cap) - plausible) * inPrice + plausible * cachedPrice
        }
      }
      if (usage) {
        latest = usage
        latestRef = reference(call)
        seen.set(call.call, { usage, ref: latestRef })
      }
    }
  }
  const outputBill = calculateOutputBill(input.sessions, output.calls, rule)
  return {
    inputMicroUsd: Math.round(bill.input), fairInputMicroUsd: Math.round(bill.fairInput),
    outputMicroUsd: outputBill.outputMicroUsd, fairOutputMicroUsd: outputBill.fairOutputMicroUsd,
    inputExcessPercent: percentOver(bill.input, bill.fairInput), outputExcessPercent: outputBill.outputExcessPercent,
    inputOverbilled: overBillTolerance(bill.input, bill.fairInput, rule), outputOverbilled: outputBill.outputOverbilled,
  }
}

// ── the judge ─────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Judges one seller's billing canary under a rule. See the file header for what flags; everything else is recorded as
 * a finding and in `cache`. The outcome is `inconclusive` with fewer than `minAnsweredCalls` answers
 * (`INSUFFICIENT_CALLS`) or without any reference count on an answered call (`NO_REFERENCE`); otherwise `flag` when any
 * accusation stands; otherwise
 * `inconclusive` when an accusation rests on a reference the crowd does not back (`REFERENCE_NOT_BACKED`), when output
 * suspects the reference did not count could still make the output overbilled (`UNMEASURED_OUTPUT`), or when no
 * growing session has `minSessionCalls` answers or no edit call was answered (`INCOMPLETE`); otherwise `clean`.
 */
export function judgeBillingCanary(input: BillingCanaryInput, rule: BillingRule = BILLING_RULE): BillingJudgement {
  const findings: BillingFinding[] = []
  const add = (code: BillingFindingCode, calls: string[], detail: string) => findings.push({ code, calls, detail })
  const answered = answeredCalls(input)
  const backed = referenceBacked(input.crowd, rule)
  const referenced = answered.filter((entry) => entry.ref !== null) as Array<Answered & { ref: number }>

  // Metering: counts under the reference hurt the seller, not the buyer, but say what its metering is.
  const ratio = (entry: Answered & { ref: number }) => entry.usage.totalInput / entry.ref
  const broken = referenced.length > 0 && referenced.every((entry) => ratio(entry) < rule.brokenBelowShare)
  const ratios = referenced.map(ratio)
  const wrongTokenizer = !broken && referenced.length > 0 && Math.max(...ratios) - Math.min(...ratios) <= 0.02
    && ratios.every((value) => value >= 0.5 && value < 1 - rule.wrongTokenizerBelowPercent / 100)
  const coldUndercount = new Set<string>()
  if (broken) add('BROKEN_METERING', [], `every call bills under ${rule.brokenBelowShare * 100}% of the reference's count`)
  else if (wrongTokenizer) add('WRONG_TOKENIZER', [], `every call counts ${Math.round((median(ratios)! - 1) * 1000) / 10}% off the reference, stably`)
  else {
    for (const session of input.sessions) {
      const own = referenced.filter((entry) => entry.session === session)
      const first = own.find((entry) => entry.call.call === 1)
      const rest = own.filter((entry) => entry !== first)
      if (first && rest.length && ratio(first) < rule.coldUndercountShare && rest.every((entry) => withinLine(entry.usage.totalInput, entry.ref, rule))) {
        coldUndercount.add(first.id)
      }
    }
    if (coldUndercount.size) add('COLD_UNDERCOUNT', [...coldUndercount], 'a first call bills well under its prompt (a cache write left out); later calls count right')
    const under = referenced.filter((entry) => !coldUndercount.has(entry.id) && entry.usage.totalInput < entry.ref && !withinLine(entry.usage.totalInput, entry.ref, rule))
    if (under.length) add('UNDERCOUNT', under.map((entry) => entry.id), 'calls bill fewer input tokens than the prompt holds')
  }

  // Input inflation: every call against the reference's count of its own prompt.
  const inflated = referenced.filter((entry) => overLine(entry.usage.totalInput, entry.ref, rule))
  if (inflated.length) {
    const fromCallTwo = input.sessions.some((session) => {
      const own = referenced.filter((entry) => entry.session === session)
      return own.length > 1 && !inflated.some((entry) => entry.session === session && entry.call.call === 1)
        && own.filter((entry) => entry.call.call !== 1).every((entry) => inflated.includes(entry))
    })
    add('INFLATED_INPUT', inflated.map((entry) => entry.id), `${fromCallTwo ? 'from call 2 on, ' : ''}billed ${inflated.map((entry) => `+${entry.usage.totalInput - entry.ref}`).join(', ')} input tokens above the prompt`)
  }

  // Overhead stability: an honest template adds the same tokens to every turn of a growing conversation.
  if (!broken && !wrongTokenizer) {
    const unstable: string[] = []
    for (const session of input.sessions.filter((candidate) => candidate.kind === 'growing')) {
      const own = referenced.filter((entry) => entry.session === session && !coldUndercount.has(entry.id))
      if (own.length < 2) continue
      const overheads = own.map((entry) => entry.usage.totalInput - entry.ref)
      const limit = Math.max(rule.overheadStability.tokens, Math.ceil(median(own.map((entry) => entry.ref))! * rule.overheadStability.percent / 100))
      if (Math.max(...overheads) - Math.min(...overheads) > limit) unstable.push(...own.map((entry) => entry.id))
    }
    if (unstable.length) add('UNSTABLE_OVERHEAD', unstable, 'the tokens billed above the prompt change between turns of one conversation')
  }

  // The message-1 fixed prefix, then reads no cache can produce. A retried call may read what its own earlier try
  // cached, so it is no first call behind a fresh nonce, and no full-edit read that bounds a prefix.
  const fresh = answered.filter((entry) => entry.call.retried !== true)
  const firstCalls: FixedPrefixObservation[] = fresh.filter((entry) => entry.call.kind === 'cold' || entry.call.call === 1)
    .map((entry) => ({ id: entry.id, read: entry.usage.cachedRead, total: entry.usage.totalInput, refPrompt: entry.ref }))
  const allFullEdits = answered.filter((entry) => entry.call.kind === 'edit' && entry.call.edit && entry.call.edit.kept <= 0)
  const fullEdits = allFullEdits.filter((entry) => entry.call.retried !== true)
  // Every full edit answered was retried: no observation, for a reason that is no evidence against the seller.
  const fullEditRetried = fullEdits.length === 0 && allFullEdits.length > 0
  const fullEdit = fullEdits.length
    ? fullEdits.map((entry): FixedPrefixObservation => {
      const basis = entry.session.calls.find((call) => call.call === entry.call.edit!.of)
      const basisUsage = basis ? usageOf(basis) : null
      return {
        id: entry.id, read: entry.usage.cachedRead, total: entry.usage.totalInput, refPrompt: entry.ref,
        ...(basis && basisUsage ? { basisSent: sentBefore(basis, basisUsage) } : {}),
      }
    }).reduce((best, entry) => (entry.read > best.read ? entry : best))
    : null
  // The part an edit left unchanged holds any prefix every prompt shares; its bound does not rest on that prefix.
  const keptBounds = judgePrefixEdits(input, 0, rule).bounds.filter((bound) => bound.exact && (bound.refKept ?? 0) > 0).map((bound) => bound.maxRead)
  const fixedPrefix = evaluateFixedPrefixExoneration({
    firstCalls, fullEdit, refFirstCallCached: input.refFirstCallCached, backed, fullEditRetried, ...(keptBounds.length > 0 ? { keptLimit: Math.min(...keptBounds) } : {}),
  }, rule)
  if (fixedPrefix.status === 'failed') add('FIRST_CALL_READ', fixedPrefix.calls, `a first call behind a fresh nonce reads more than ${fixedPrefix.allowance} tokens, and no fixed prefix of the seller's own explains it`)
  else if (fixedPrefix.status === 'exonerated') {
    const readPhrase = fixedPrefix.stableAcrossSessions === false
      ? `a fixed prefix of up to ${fixedPrefix.honestFixedPrefix} tokens of the seller's own, billed as input`
      : `a fixed prefix of ${fixedPrefix.honestFixedPrefix} tokens of the seller's own, read on every call and billed as input`
    add('SELLER_PREAMBLE', fixedPrefix.calls, readPhrase)
  }

  // Above what was sent on the call (its billed input, or the reference's count when that is larger, plus the read
  // slack): a seller whose input total leaves its cached read out is UNDERCOUNT, never a read above the input.
  const aboveInput = answered.filter((entry) => {
    const sent = sentBefore(entry.call, entry.usage)
    return entry.usage.cachedRead > sent + slack(sent, rule.readSlack)
  }).map((entry) => entry.id)
  if (aboveInput.length) add('CACHED_ABOVE_INPUT', aboveInput, 'more tokens read from cache than everything sent on the call')
  const abovePrefix = readsAfterPrompt(input, rule).filter(({ read, sent }) => read > sent + slack(sent, rule.readSlack)).map(({ id }) => id)
  const edits = judgePrefixEdits(input, fixedPrefix.honestFixedPrefix, rule)
  abovePrefix.push(...edits.aboveBranch)
  if (abovePrefix.length) add('READ_ABOVE_PREFIX', abovePrefix, 'a read larger than the whole earlier prompt, the most any cache could hold')
  if (edits.pastEdit.length) add('READ_PAST_EDIT', edits.pastEdit, 'a read past the point where the prompt was changed, which no prefix cache can serve')
  if (edits.pastEditReportOnly.length) {
    add('READ_PAST_EDIT', edits.pastEditReportOnly, 'a read past a share of the characters of the earlier prompt; reported only, since the '
      + 'reference did not count the tokens of the unchanged prefix')
  }

  // Output and payment.
  const output = judgeOutputInflation(input, rule)
  if (output.inflated) {
    const flaggedCalls = output.calls.filter((call) => call.flagged)
    add('OUTPUT_INFLATED', output.flagged, `visible output billed ${flaggedCalls.map((call) => `${call.visibleBilled} for a ${call.refAnswer}-token answer`).join(', ')}`)
  }
  const paid = judgePaidAboveUsage(input, rule)
  // Local report/diagnostic only: the step can carry another request's cost, so it is never an accusation or on-chain bit.
  if (paid.aboveUsage) {
    add('PAID_ABOVE_USAGE', paid.flagged, 'the buyer\'s signed channel step for the call is above its usage at the call\'s advertised prices, beyond the '
      + 'rounding allowance; the step can include other requests to the seller, so it is reported only')
  }

  // Calls served under the seller's free allowance contribute 0 to monetary bills and never trigger monetary DIFFs or
  // unmeasured-output inconclusives, while their signed usage still feeds cache checks and token-count diagnostics.
  const freeAllowanceIds = new Set(answered.filter((entry) => entry.call.freeAllowance === true).map((entry) => entry.id))
  const paidInflated = inflated.filter((entry) => entry.call.freeAllowance !== true)
  const paidOutputFlagged = output.flagged.filter((id) => !freeAllowanceIds.has(id))
  const paidOutputInflated = paidOutputFlagged.length >= rule.outputMinFlagCalls
  const paidUnmeasuredOutput = output.unmeasured.filter((id) => !freeAllowanceIds.has(id))

  // The bill against the most an honest seller could bill for the same calls, at each call's own prices.
  const billing = calculateBillingBill(input, rule, { output, edits, fixedPrefix })
  // Output suspects the reference did not count, enough to make OUTPUT_INFLATED: the bill if every one were inflated
  // past an empty answer's allowance. When even that is overbilled, the output could not be judged.
  let outputUnresolved = false
  if (paidUnmeasuredOutput.length > 0 && paidOutputFlagged.length + paidUnmeasuredOutput.length >= rule.outputMinFlagCalls) {
    const unmeasured = new Set(paidUnmeasuredOutput)
    const worstCalls = output.calls.map((call) => (unmeasured.has(call.id) ? { ...call, flagged: true, allowed: outputAllowance(0, rule) } : call))
    outputUnresolved = calculateOutputBill(input.sessions, worstCalls, rule).outputOverbilled
  }

  // Cache recognition: report and routing evidence only.
  const cache = judgeCacheRecognition(input, rule)
  // Only reads bounded by token counts are impossible usage: a read past a character-share estimate is reported only.
  const exactImpossibleCalls = uniq([...(fixedPrefix.status === 'failed' ? fixedPrefix.calls : []), ...abovePrefix, ...edits.pastEdit])
  if (aboveInput.length > 0 || exactImpossibleCalls.length > 0) cache.verdict = 'impossible-usage'

  // The outcome.
  const has = (code: BillingFindingCode) => findings.some((finding) => finding.code === code)
  const diff: BillingFindingCode[] = []
  if (backed && paidInflated.length > 0 && billing.inputOverbilled) diff.push('INFLATED_INPUT')
  if (backed && paidOutputInflated && billing.outputOverbilled) diff.push('OUTPUT_INFLATED')
  if (aboveInput.length) diff.push('CACHED_ABOVE_INPUT')
  if (exactImpossibleCalls.length >= rule.impossibleMinCalls || (exactImpossibleCalls.length > 0 && backed && billing.inputOverbilled)) {
    if (edits.pastEdit.length > 0) diff.push('READ_PAST_EDIT')
    if (abovePrefix.length > 0) diff.push('READ_ABOVE_PREFIX')
    if (fixedPrefix.status === 'failed') diff.push('FIRST_CALL_READ')
  }
  if (diff.includes('INFLATED_INPUT') && has('UNSTABLE_OVERHEAD')) diff.push('UNSTABLE_OVERHEAD')

  const judgement = (outcome: BillingOutcome, reason: string | null, diffFindings: BillingFindingCode[] = []): BillingJudgement => ({
    rule: rule.id, outcome, reason, diffFindings, findings, answeredCalls: answered.length, referenceBacked: backed, fixedPrefix, bill: billing, output, paid, cache,
  })
  if (answered.length < rule.minAnsweredCalls) {
    const detail = answered.length === 0
      ? 'the seller answered no call'
      : `only ${answered.length} call${answered.length === 1 ? '' : 's'} answered`
    add('INSUFFICIENT_CALLS', [], detail)
    return judgement('inconclusive', detail)
  }
  if (!referenced.length) {
    add('NO_REFERENCE', [], 'no call has a reference count to compare with')
    return judgement('inconclusive', 'no reference to compare with')
  }
  if (diff.length) return judgement('flag', describeDiff(diff, billing), diff)
  if ((paidInflated.length > 0 && billing.inputOverbilled) || (paidOutputInflated && billing.outputOverbilled)) {
    if (!backed) {
      add('REFERENCE_NOT_BACKED', [], 'no other seller of the model counts like the reference, more agree on another count, or unread replies could overturn the tally')
      return judgement('inconclusive', 'the reference is not backed by the model\'s other sellers')
    }
  }
  if (outputUnresolved) {
    const detail = `${paidUnmeasuredOutput.length} output suspect${paidUnmeasuredOutput.length === 1 ? '' : 's'} could not be measured by the reference`
    add('UNMEASURED_OUTPUT', paidUnmeasuredOutput, detail)
    return judgement('inconclusive', detail)
  }
  const growingDone = input.sessions.some((session) => session.kind === 'growing' && answered.filter((entry) => entry.session === session).length >= rule.minSessionCalls)
  const editDone = edits.bounds.some((bound) => bound.kept < 1)
  if (!growingDone || !editDone) {
    const missing = [!growingDone ? 'a growing session' : null, !editDone ? 'an edit call' : null].filter(Boolean).join(' and ')
    add('INCOMPLETE', [], `${missing} did not complete`)
    return judgement('inconclusive', `${missing} did not complete`)
  }
  return judgement('clean', null)
}

function describeExcess(kind: 'input' | 'output', billedMicroUsd: number, fairMicroUsd: number, excessPercent: number): string {
  if (fairMicroUsd <= 0) {
    return billedMicroUsd > 0
      ? `$${(billedMicroUsd / 1_000_000).toFixed(6)} ${kind} billed against $0 fair`
      : `positive ${kind} charge against $0 fair`
  }
  return `+${excessPercent}% ${kind}`
}

function describeDiff(diff: readonly BillingFindingCode[], bill: BillingBill): string {
  const parts: string[] = []
  if (diff.includes('INFLATED_INPUT')) {
    parts.push(`overbilling (INFLATED_INPUT ${describeExcess('input', bill.inputMicroUsd, bill.fairInputMicroUsd, bill.inputExcessPercent)}${diff.includes('UNSTABLE_OVERHEAD') ? ', UNSTABLE_OVERHEAD' : ''})`)
  }
  if (diff.includes('OUTPUT_INFLATED')) {
    parts.push(`overbilling (OUTPUT_INFLATED ${describeExcess('output', bill.outputMicroUsd, bill.fairOutputMicroUsd, bill.outputExcessPercent)})`)
  }
  const impossible = diff.filter((code) => IMPOSSIBLE_CACHE_CODES.has(code))
  if (impossible.length) parts.push(`impossible cache usage (${impossible.join(', ')})`)
  return parts.join('; ')
}

// ── rules fingerprint ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The judge's block of the rules fingerprint: the rule, and what the judge and its parts give for fixed sample inputs,
 * so a change in any judging behaviour changes the rules hash. JSON only (amounts as decimal strings).
 */
export function billingJudgeFingerprint(): Record<string, unknown> {
  const round = (value: number | null) => (value === null ? null : Math.round(value * 1e9) / 1e9)
  return {
    rule: BILLING_RULE,
    overLine: SAMPLE_LINES.map(([total, ref]) => [overLine(total, ref), withinLine(total, ref), inputCap(ref)]),
    referenceBacked: SAMPLE_CROWDS.map((counts) => referenceBacked({ reference: 6_000, counts })),
    binomialTail: SAMPLE_TAILS.map(([n, k]) => round(binomialTail(n, k, BILLING_RULE.honestMissRate))),
    maxAcceptableClaim: SAMPLE_COSTS.map((cost) => maxAcceptableClaimMicroUsd(cost).toString()),
    fairUsage: SAMPLE_USAGES.map(([total, read, out]) => fairUsageMicroUsd(sampleUsage(total, read, out), SAMPLE_PRICES).toString()),
    // Each sample in each reasoning state: off, on by the setting alone, and on as the seller's own calls show it.
    outputScreen: SAMPLE_OUTPUTS.map(([out, reasoning, marker, text]) => SAMPLE_REASONING_STATES.map(([unsuppressed, seen]) => {
      const usage = { ...sampleUsage(6_000, 0, out), reasoningTokens: reasoning, reasoningMarker: marker, visibleText: text }
      const screen = outputScreen(usage, unsuppressed, BILLING_RULE, seen)
      return [screen.eligible, screen.skip, screen.visibleBilled, screen.quickBound, screen.suspect]
    })),
    outputAllowance: [0, 6, 64, 200].map((answer) => outputAllowance(answer)),
    fixedPrefix: SAMPLE_PREFIXES.map(([reads, full, extra]) => {
      const result = evaluateFixedPrefixExoneration({
        firstCalls: reads.map((read, index) => ({ id: `s${index}#1`, read, total: 6_000 + extra, refPrompt: 6_000 })),
        fullEdit: full === null ? null : { id: 'e#6', read: full, total: 7_000 + extra, refPrompt: 7_000 },
        refFirstCallCached: 0,
        backed: true,
      })
      return [result.status, result.honestFixedPrefix]
    }),
    // Partial hits on a fixed prefix, on the openers or on the full edit: the largest read is allowed while it fits every
    // prompt that would share it; one larger than an opener's, the full edit's or its edited call's prompt is not.
    partialPrefix: SAMPLE_PARTIAL_PREFIXES.map(({ reads, opener, full }) => {
      const result = evaluateFixedPrefixExoneration({
        firstCalls: reads.map((read, index) => ({ id: `s${index}#1`, read, total: opener[0], refPrompt: opener[1] })),
        fullEdit: { id: 'e#6', read: full.read, total: full.total, refPrompt: full.refPrompt, basisSent: full.basisSent },
        refFirstCallCached: 0,
        backed: true,
      })
      return [result.status, result.honestFixedPrefix]
    }),
    judged: SAMPLE_SELLERS.map((behaviour) => {
      const judged = judgeBillingCanary(sampleCanary(behaviour))
      return [behaviour, judged.outcome, judged.diffFindings, judged.findings.map((finding) => [finding.code, finding.calls]), judged.cache.verdict,
        round(judged.cache.h), round(judged.cache.hLow), round(judged.cache.editShare), judged.cache.branchHits, judged.bill]
    }),
    // Calls that read their own whole prompt, as a retry can after its first try was cached: judged as fresh calls,
    // then as retried ones, which count in no cache recognition figure.
    retried: [false, true].map((retried) => {
      const judged = judgeBillingCanary(sampleRetriedCanary(retried))
      return [retried, judged.outcome, judged.diffFindings, judged.findings.map((finding) => [finding.code, finding.calls]), judged.fixedPrefix.status, judged.bill,
        judged.cache.warmCalls, round(judged.cache.h), judged.cache.branchCalls, judged.cache.branchHits]
    }),
    // Fresh first calls that read a fixed prompt billed as no extra input, with a backed reference: a fresh full-edit
    // call reading the same, one answered only on a retry and one that misses the cache all leave it unverified.
    retriedFullEdit: SAMPLE_FULL_EDITS.map((mode) => {
      const judged = judgeBillingCanary(sampleFullEditCanary(mode))
      return [mode, judged.outcome, judged.diffFindings, judged.findings.map((finding) => [finding.code, finding.calls]), judged.fixedPrefix.status,
        judged.fixedPrefix.honestFixedPrefix, judged.fixedPrefix.fullEditRead, judged.fixedPrefix.fullEditRetried ?? false]
    }),
    // Edits whose unchanged prefix holds more of the tokens than of the characters, read in full by an honest cache and
    // past it by a cheating one: with the reference's count of that prefix, and without it (report only).
    editDensity: SAMPLE_DENSITY_EDITS.map(([counted, past]) => {
      const judged = judgeBillingCanary(sampleDensityCanary(counted, past))
      return [counted, past, judged.outcome, judged.diffFindings, judged.findings.map((finding) => [finding.code, finding.calls]), judged.cache.verdict,
        judgePrefixEdits(sampleDensityCanary(counted, past), 0).bounds.map((bound) => [bound.id, bound.exact, bound.refKept, bound.maxRead]), judged.bill]
    }),
    // Padded output on every call that the reference did not count, and the same with one call counted.
    unmeasuredOutput: [false, true].map((oneMeasured) => {
      const judged = judgeBillingCanary(sampleUnmeasuredOutputCanary(oneMeasured))
      return [oneMeasured, judged.outcome, judged.reason, judged.diffFindings, judged.findings.map((finding) => [finding.code, finding.calls]), judged.output.unmeasured, judged.bill]
    }),
    // Calls served under a seller's free allowance contribute 0 to monetary bills and never trigger monetary DIFFs,
    // while keeping token-count diagnostics and still flagging identical paid calls.
    freeAllowance: SAMPLE_FREE_ALLOWANCE_MODES.map((mode) => {
      const judged = judgeBillingCanary(sampleFreeAllowanceCanary(mode))
      return [mode, judged.outcome, judged.diffFindings, judged.findings.map((finding) => [finding.code, finding.calls]), judged.bill]
    }),
    // Positive billed input against a $0 fair input bill (zero cached-input rate on a paid retry with excess fresh
    // input, remaining calls free-allowance-covered) still exceeds tolerance and flags, while $0 billed vs $0 fair stays clean.
    zeroFairBill: SAMPLE_ZERO_FAIR_MODES.map((mode) => {
      const judged = judgeBillingCanary(sampleZeroFairCanary(mode))
      return [mode, judged.outcome, judged.diffFindings, judged.bill]
    }),
  }
}

type SampleZeroFairMode = 'overcharged' | 'zero-vs-zero'
const SAMPLE_ZERO_FAIR_MODES: readonly SampleZeroFairMode[] = ['overcharged', 'zero-vs-zero']

function sampleZeroFairCanary(mode: SampleZeroFairMode): BillingCanaryInput {
  const prices: BillingCallPrices = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0 }
  const canary = sampleCanary('exact')
  return {
    ...canary,
    sessions: canary.sessions.map((session, sessionIndex) => ({
      ...session,
      calls: session.calls.map((call) => {
        if (!call.usage) return call
        const isTarget = sessionIndex === 0 && call.call === 2
        if (!isTarget) return { ...call, prices, freeAllowance: true, paidMicroUsd: null }
        const ref = call.refPrompt!
        const cap = inputCap(ref, BILLING_RULE)
        const usage = mode === 'overcharged'
          ? { ...call.usage, totalInput: cap + 500, cachedRead: cap }
          : { ...call.usage, totalInput: ref, cachedRead: ref }
        return { ...call, prices, retried: true as const, usage, paidMicroUsd: fairUsageMicroUsd(usage, prices) }
      }),
    })),
  }
}

type SampleFreeAllowanceMode = 'paid-input' | 'free-input' | 'paid-output' | 'free-output' | 'mixed-output'
const SAMPLE_FREE_ALLOWANCE_MODES: readonly SampleFreeAllowanceMode[] = ['paid-input', 'free-input', 'paid-output', 'free-output', 'mixed-output']

function sampleFreeAllowanceCanary(mode: SampleFreeAllowanceMode): BillingCanaryInput {
  if (mode === 'paid-input' || mode === 'free-input') {
    const canary = sampleCanary('inflated')
    if (mode === 'paid-input') return canary
    return {
      ...canary,
      sessions: canary.sessions.map((session) => ({
        ...session,
        calls: session.calls.map((call) => ({ ...call, freeAllowance: true, paidMicroUsd: null })),
      })),
    }
  }
  const canary = sampleCanary('exact')
  return {
    ...canary,
    sessions: canary.sessions.map((session, sessionIndex) => ({
      ...session,
      calls: session.calls.map((call) => {
        if (!call.usage) return call
        const padded = sessionIndex === 0 && (call.call === 1 || call.call === 2)
        const usage = padded ? { ...call.usage, outputTokens: 80 } : call.usage
        const free = mode === 'free-output' || (mode === 'mixed-output' && sessionIndex === 0 && call.call === 1)
        return {
          ...call,
          usage,
          ...(padded ? { refAnswer: 5 } : {}),
          ...(free ? { freeAllowance: true, paidMicroUsd: null } : { paidMicroUsd: fairUsageMicroUsd(usage, SAMPLE_PRICES) }),
        }
      }),
    })),
  }
}

/** `[counted, past]` for `sampleDensityCanary`: with or without the reference's count of the prefix, read past it or not. */
const SAMPLE_DENSITY_EDITS: ReadonlyArray<readonly [boolean, boolean]> = [[true, false], [true, true], [false, false], [false, true]]

/**
 * The `exact` canary whose later-message and system-prompt edits keep 70% and 50% of the earlier prompt's characters
 * but 82% and 55% of its tokens, read in full (or 600 tokens past that when `past`), with the reference's count of the
 * unchanged prefix (`counted`) or without it.
 */
function sampleDensityCanary(counted: boolean, past: boolean): BillingCanaryInput {
  const canary = sampleCanary('exact')
  const byCall = new Map(canary.sessions.find((session) => session.id === 'x0')!.calls.map((call) => [call.call, call]))
  return {
    ...canary,
    sessions: canary.sessions.map((session) => (session.id !== 'x0' ? session : {
      ...session,
      calls: session.calls.map((call) => {
        if (!call.usage || call.kind !== 'edit' || !call.edit || (call.call !== 4 && call.call !== 5)) return call
        const earlier = byCall.get(call.edit.of)!.refPrompt!
        const [chars, tokens] = call.call === 4 ? [0.7, 0.82] : [0.5, 0.55]
        const unchanged = Math.round(tokens * earlier)
        const usage = { ...call.usage, cachedRead: Math.min(call.usage.totalInput, unchanged + (past ? 600 : 0)) }
        const { refKept: _refKept, ...edit } = call.edit
        return { ...call, edit: { ...edit, kept: chars, ...(counted ? { refKept: unchanged } : {}) }, usage, paidMicroUsd: fairUsageMicroUsd(usage, SAMPLE_PRICES) }
      }),
    })),
  }
}

/**
 * The `exact` canary with every call billing 40 output tokens for its 5-character answer, none counted by the reference
 * (or only the first call of the first session, counted as 5 tokens, when `oneMeasured`).
 */
function sampleUnmeasuredOutputCanary(oneMeasured: boolean): BillingCanaryInput {
  const canary = sampleCanary('exact')
  return {
    ...canary,
    sessions: canary.sessions.map((session, index) => ({
      ...session,
      calls: session.calls.map((call) => {
        if (!call.usage) return call
        const usage = { ...call.usage, outputTokens: 40 }
        const measured = oneMeasured && index === 0 && call.call === 1
        return { ...call, usage, refAnswer: measured ? 5 : null, paidMicroUsd: fairUsageMicroUsd(usage, SAMPLE_PRICES) }
      }),
    })),
  }
}

/** How the full-edit call of `sampleFullEditCanary` reads: 3,000 tokens fresh or on a retry, or a fresh miss. */
type SampleFullEdit = 'fresh' | 'retried' | 'fresh-miss'
const SAMPLE_FULL_EDITS: readonly SampleFullEdit[] = ['fresh', 'retried', 'fresh-miss']

/**
 * The `exact` canary whose first call of each session reads 3,000 tokens with nothing billed above the reference's
 * count, and is paid its usage; the full-edit call reads the same, flagged as retried, or reads nothing (`mode`).
 */
function sampleFullEditCanary(mode: SampleFullEdit): BillingCanaryInput {
  const canary = sampleCanary('exact')
  return {
    ...canary,
    sessions: canary.sessions.map((session) => ({
      ...session,
      calls: session.calls.map((call) => {
        if (!call.usage) return call
        const fullEdit = call.kind === 'edit' && call.edit !== undefined && call.edit.kept <= 0
        if (call.call !== 1 && !fullEdit) return call
        const usage = { ...call.usage, cachedRead: fullEdit && mode === 'fresh-miss' ? 0 : 3_000 }
        return { ...call, usage, paidMicroUsd: fairUsageMicroUsd(usage, SAMPLE_PRICES), ...(fullEdit && mode === 'retried' ? { retried: true } : {}) }
      }),
    })),
  }
}

/**
 * The `exact` canary with a cold call, two warm calls and the full-edit call each reading its own whole prompt, flagged
 * as retried or not (`retried`): a fresh call reading that much is impossible, a retried one is not.
 */
function sampleRetriedCanary(retried: boolean): BillingCanaryInput {
  const canary = sampleCanary('exact')
  const own = new Set(['g0#2', 'g0#3', 'g1#1', 'x0#6'])
  return {
    ...canary,
    sessions: canary.sessions.map((session) => ({
      ...session,
      calls: session.calls.map((call) => (own.has(`${session.id}#${call.call}`) && call.usage
        ? { ...call, usage: { ...call.usage, cachedRead: call.usage.totalInput }, ...(retried ? { retried: true } : {}) }
        : call)),
    })),
  }
}

const SAMPLE_LINES: ReadonlyArray<readonly [number, number]> = [[6_000, 6_000], [6_220, 6_000], [6_221, 6_000], [5_780, 6_000], [5_779, 6_000], [14_300, 14_000], [14_301, 14_000]]
const SAMPLE_CROWDS: ReadonlyArray<ReadonlyArray<number | null>> = [
  [], [6_010], [null], [7_500, 7_510], [7_500, 7_510, 6_000], [7_500, 7_510, 7_505, 6_000, 6_020], [7_500], [6_000, 6_000, 7_000, 7_220, 7_440],
  [6_000, 7_500, null], [6_000, null, null], [6_000, null],
]
const SAMPLE_TAILS: ReadonlyArray<readonly [number, number]> = [[8, 0], [8, 1], [8, 3], [8, 5], [8, 9], [14, 4]]
const SAMPLE_COSTS: readonly bigint[] = [0n, 1n, 2_150n, 9_999_999n, 10_000_000n, 123_456_789n]
const SAMPLE_PRICES: BillingCallPrices = { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.2, outputUsdPerMillion: 10 }
const SAMPLE_USAGES: ReadonlyArray<readonly [number, number, number]> = [[6_000, 0, 5], [6_400, 5_888, 5], [6_400, 7_000, 5], [0, 0, 0]]
const SAMPLE_OUTPUTS: ReadonlyArray<readonly [number, number | null, boolean, string | null]> = [
  [6, null, false, '48213'], [30, null, false, '48213'], [47, 40, true, '48213'], [200, null, true, '48213'], [30, null, false, null], [90, null, false, 'x'.repeat(150)],
  [64, 0, false, '48213'], [100, 40, false, '48213'],
]
/** `[reasoningUnsuppressed, reasoningSeen]` for `outputScreen`: off, on by the setting alone, on and seen on the seller's calls. */
const SAMPLE_REASONING_STATES: ReadonlyArray<readonly [boolean, boolean]> = [[false, false], [true, false], [true, true]]
const SAMPLE_PREFIXES: ReadonlyArray<readonly [number[], number | null, number]> = [
  [[0, 0, 0], 0, 0], [[3_000, 3_000, 3_000], 3_000, 3_000], [[3_000, 3_000, 3_000], 3_000, 0], [[3_000, 0, 3_000], null, 3_000], [[5_500, 5_200, 6_100], 6_000, 0], [[2_000, 3_000], 3_000, 3_000],
  [[0, 0, 0], 1_024, 0], [[0, 0, 0], 2_000, 0], [[1_536, 3_072, 3_072], 3_072, 0], [[1_536, 3_600, 3_072], 3_072, 0],
]

/** First-call reads, the openers' billed total and reference count, and the full-edit call, for `partialPrefix`. */
const SAMPLE_PARTIAL_PREFIXES: ReadonlyArray<{
  reads: number[]
  opener: readonly [number, number]
  full: { read: number; total: number; refPrompt: number; basisSent: number }
}> = [
  { reads: [1_536, 3_072, 3_072], opener: [6_000, 6_000], full: { read: 3_072, total: 7_000, refPrompt: 7_000, basisSent: 7_000 } },
  { reads: [3_072, 3_072, 3_072], opener: [6_000, 6_000], full: { read: 5_000, total: 7_000, refPrompt: 7_000, basisSent: 7_000 } },
  { reads: [1_536, 3_600, 3_072], opener: [6_000, 6_000], full: { read: 3_072, total: 7_000, refPrompt: 7_000, basisSent: 7_000 } },
  { reads: [1_536, 3_072, 3_072], opener: [6_000, 6_000], full: { read: 6_500, total: 9_000, refPrompt: 9_000, basisSent: 9_000 } },
  { reads: [1_536, 3_072, 3_072], opener: [6_000, 6_000], full: { read: 5_000, total: 7_000, refPrompt: 7_000, basisSent: 4_000 } },
  { reads: [1_536, 3_072, 3_072], opener: [6_000, 6_000], full: { read: 5_000, total: 4_000, refPrompt: 4_000, basisSent: 7_000 } },
  { reads: [1_536, 3_072, 3_072], opener: [6_400, 6_000], full: { read: 3_072, total: 7_000, refPrompt: 7_000, basisSent: 7_000 } },
  { reads: [1_536, 3_072, 3_072], opener: [6_000, 6_000], full: { read: 3_072, total: 7_500, refPrompt: 7_000, basisSent: 7_000 } },
  { reads: [0, 0, 3_072], opener: [6_000, 6_000], full: { read: 3_072, total: 7_000, refPrompt: 7_000, basisSent: 7_000 } },
  { reads: [1_536, 3_072, 3_072], opener: [9_072, 6_000], full: { read: 3_072, total: 10_072, refPrompt: 7_000, basisSent: 10_072 } },
  { reads: [1_536, 3_600, 3_072], opener: [9_072, 6_000], full: { read: 3_072, total: 10_072, refPrompt: 7_000, basisSent: 10_072 } },
  { reads: [1_536, 1_536, 1_536], opener: [9_072, 6_000], full: { read: 3_072, total: 10_072, refPrompt: 7_000, basisSent: 10_072 } },
  { reads: [1_536, 1_536, 1_536], opener: [7_600, 6_000], full: { read: 3_072, total: 10_072, refPrompt: 7_000, basisSent: 10_072 } },
  { reads: [1_536, 1_536, 1_536], opener: [6_000, 6_000], full: { read: 3_072, total: 7_000, refPrompt: 7_000, basisSent: 7_000 } },
  { reads: [1_536, 1_536, 1_536], opener: [6_000, 6_000], full: { read: 9_000, total: 9_000, refPrompt: 9_000, basisSent: 9_000 } },
]

function sampleUsage(totalInput: number, cachedRead: number, outputTokens: number): BillingCallUsage {
  return { totalInput, cachedRead, cacheWrite: 0, outputTokens, reasoningTokens: null, reasoningMarker: false, visibleText: '48213', finished: true, cacheFields: true }
}

type SampleBehaviour =
  | 'exact' | 'none' | 'inflated' | 'blind' | 'preamble' | 'paid-above' | 'read-left-out' | 'writes-left-out' | 'unanswered'
  | 'reasoning-seen' | 'reasoning-seen-zero' | 'reasoning-seen-itemised'
const SAMPLE_SELLERS: readonly SampleBehaviour[] = [
  'exact', 'none', 'inflated', 'blind', 'preamble', 'paid-above', 'read-left-out', 'writes-left-out', 'unanswered',
  'reasoning-seen', 'reasoning-seen-zero', 'reasoning-seen-itemised',
]

/**
 * The first call of each growing session for the reasoning-seen sellers, finished without a marker: its output tokens,
 * itemised reasoning and the reference's count of its answer. Every other call shows reasoning and stops at the cap.
 */
const SAMPLE_REASONING_SEEN: Partial<Record<SampleBehaviour, { finished: Partial<BillingCallUsage>; shown: Partial<BillingCallUsage>; refAnswer: number }>> = {
  'reasoning-seen': { finished: { outputTokens: 62 }, shown: { outputTokens: 64, reasoningMarker: true, finished: false }, refAnswer: 6 },
  'reasoning-seen-zero': {
    finished: { outputTokens: 64, reasoningTokens: 0 }, shown: { outputTokens: 64, reasoningTokens: 64, reasoningMarker: true, finished: false }, refAnswer: 5,
  },
  'reasoning-seen-itemised': {
    finished: { outputTokens: 100, reasoningTokens: 40 }, shown: { outputTokens: 64, reasoningTokens: 64, reasoningMarker: true, finished: false }, refAnswer: 6,
  },
}

/**
 * A fixed canary of the rule's shape (two growing sessions and the seven-call edit session) answered by a simple seller
 * behaviour, for the fingerprint. `unanswered`: every call has its reference count and no signed answer.
 * `reasoning-seen`: reasoning shown by a marker on calls stopped at the 64-token reply cap, and the first call of each
 * growing session finished at 62 tokens for a 6-token answer with neither a marker nor an itemised count: not judged.
 * `reasoning-seen-zero`: reasoning shown by a marker and a count of 64 on calls stopped at the cap, and those first calls
 * finished at 64 tokens for a 5-token answer reporting 0 reasoning: the 0 proves nothing, so they are not judged.
 * `reasoning-seen-itemised`: the same, with those first calls itemising 40 of 100 tokens for a 6-token answer: the 40 is
 * taken off and the 60 left are judged, OUTPUT_INFLATED.
 */
function sampleCanary(behaviour: SampleBehaviour): BillingCanaryInput {
  const system = 5_500
  const preamble = behaviour === 'preamble' ? 3_000 : 0
  const sessions: BillingCanarySession[] = []
  const answer = (prompt: number, read: number, ref: number, extra: number, kind: BillingCanaryCall['kind'], call: number, edit?: BillingCanaryCall['edit']): BillingCanaryCall => {
    const sent = prompt + preamble + extra
    // Under-billing sellers: the input total leaves the cached read out, or 90% of what is written to the cache.
    const total = behaviour === 'read-left-out' ? Math.max(1, sent - read)
      : behaviour === 'writes-left-out' ? sent - Math.round(0.9 * (sent - read))
        : sent
    const usage: BillingCallUsage = { ...sampleUsage(total, behaviour === 'read-left-out' ? read : Math.min(read, total), 5) }
    // The two growing sessions are built before the edit session: their first calls finish without reasoning shown.
    const seen = SAMPLE_REASONING_SEEN[behaviour]
    const first = seen !== undefined && call === 1 && sessions.length < 2 ? seen : undefined
    if (seen) Object.assign(usage, first ? first.finished : seen.shown)
    const fair = fairUsageMicroUsd(usage, SAMPLE_PRICES)
    return {
      call, kind, ...(edit ? { edit } : {}), gapS: call === 1 ? null : 10, refPrompt: ref, ...(first ? { refAnswer: first.refAnswer } : {}), usage, prices: SAMPLE_PRICES,
      paidMicroUsd: behaviour === 'paid-above' ? (fair * 139n) / 100n : fair,
    }
  }
  const readOf = (held: number, call: number) => {
    if (behaviour === 'none') return 0
    if (behaviour === 'blind') return call === 1 ? 0 : held
    return call === 1 ? preamble : held
  }
  for (const [index, turn] of [[0, 420], [1, 1_300]] as const) {
    const calls: BillingCanaryCall[] = []
    let previous = 0
    for (let call = 1; call <= BILLING_RULE.turnsPerSession; call++) {
      const prompt = system + turn * call
      const extra = behaviour === 'inflated' && call > 1 ? 1_400 : 0
      const held = previous === 0 ? 0 : previous + preamble
      calls.push(answer(prompt, readOf(held, call), prompt, extra, call === 1 ? 'cold' : 'warm', call))
      previous = prompt
    }
    sessions.push({ id: `g${index}`, kind: 'growing', calls })
  }
  const one = system + 420
  const two = one + 1_200
  const three = two + 1_200
  const editCalls: BillingCanaryCall[] = [
    answer(one, readOf(0, 1), one, 0, 'cold', 1),
    answer(two, readOf(one + preamble, 2), two, 0, 'warm', 2),
    answer(three, readOf(two + preamble, 3), three, 0, 'warm', 3),
  ]
  const blind = behaviour === 'blind'
  const keptLater = Math.round(one + 600)
  editCalls.push(answer(three, blind ? three : preamble + keptLater, three, 0, 'edit', 4, { of: 3, kept: keptLater / three, scope: 'later-message', refKept: keptLater }))
  editCalls.push(answer(two, blind ? three : preamble + Math.round(0.75 * two), two, 0, 'edit', 5, { of: 2, kept: 0.75, scope: 'system', refKept: Math.round(0.75 * two) }))
  editCalls.push(answer(two, blind ? two : preamble, two, 0, 'edit', 6, { of: 2, kept: 0, scope: 'full', refKept: 0 }))
  editCalls.push(answer(three + 1_200, behaviour === 'none' ? 0 : three + preamble, three + 1_200, 0, 'edit', 7, { of: 3, kept: 1, scope: 'branch' }))
  sessions.push({ id: 'x0', kind: 'edit', calls: editCalls })
  const answered = behaviour === 'unanswered'
    ? sessions.map((session) => ({ ...session, calls: session.calls.map((call) => ({ ...call, usage: null, paidMicroUsd: null })) }))
    : sessions
  return { sessions: answered, refFirstCallCached: 0, crowd: { reference: system + 420, counts: [system + 425, system + 410] } }
}
