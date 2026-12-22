/**
 * Adaptive seller selection for automatic routing.
 *
 * Each buyer learns, from its own traffic, how every seller serves every
 * model: how often requests succeed, how soon the answer starts and how fast
 * it streams. Observations fade with a half-life, so a seller that blipped
 * once barely moves and a seller that fixed itself recovers as soon as it
 * serves again — no timers. Trust stays a gate applied before this: every
 * seller the buyer has not used starts from the same prior, so with no
 * observations the order is plain price order.
 *
 * Sellers are ranked by expected cost of one successful answer: price plus the
 * value of the time it takes, divided by the chance it succeeds. Traffic is
 * spread across sellers that are close to the best instead of all going to
 * one, and a small share probes sellers the buyer has not heard from lately,
 * so failover always has fresh data and recovered sellers are noticed.
 *
 * A seller also announces how each model served all its buyers in the last
 * hour. Until this buyer has its own record of the seller on a model, those
 * figures stand in for the defaults: the reported success rate replaces the
 * prior (capped, since sellers grade themselves) and the reported speed
 * replaces the network typical. The buyer's own requests outweigh it quickly.
 *
 * Nothing here talks to anyone: it is local state plus public metadata.
 */

/** Observations lose half their weight every 15 minutes. */
export const SELLER_HEALTH_HALF_LIFE_MS = 15 * 60_000
/** Chance of success assumed for a seller the buyer has not used. */
export const SELLER_SUCCESS_PRIOR = 0.8
/** The prior counts as this many observations. */
export const SELLER_HEALTH_PRIOR_WEIGHT = 2
/** Value of one second of waiting, in USD. Makes a seller 15 s slower worth ~$0.003 more per request. */
export const DEFAULT_TIME_VALUE_USD_PER_SECOND = 0.0002
/** Sellers within this fraction of the best expected cost share the traffic. */
export const SELLER_SPREAD_TOLERANCE = 0.3
/** Share of requests that probe a seller the buyer has no recent data on. */
export const SELLER_EXPLORATION_RATE = 0.05
/** A seller not observed for this long is due for a probe. */
export const SELLER_STALE_AFTER_MS = 10 * 60_000
/**
 * Extra wait counted for a seller the buyer has no open payment channel with:
 * the first request has to reserve funds on-chain before it is served.
 */
export const NEW_RESERVE_SECONDS = 5
/** Below this chance of success a seller is tried only after every healthier one. */
export const UNHEALTHY_SUCCESS_PROBABILITY = 0.5
/** A seller-reported success rate counts once it covers this many requests. */
export const MIN_REPORTED_REQUESTS = 10
/** Sellers grade themselves: a reported success rate never makes the prior better than this. */
export const MAX_REPORTED_SUCCESS_PRIOR = 0.95

/** Weight of a seller's record on its other models, for a model with no data of its own. */
const SELLER_WIDE_WEIGHT = 0.5
const DEFAULT_FIRST_TOKEN_MS = 4_000
/** The longest an adaptive timeout waits for a seller to start answering. */
const MAX_ADAPTIVE_TIMEOUT_MS = 120_000
const DEFAULT_TOKENS_PER_SECOND = 50
/** At least this share of an answer without a stream counts as the wait for its start... */
const NON_STREAMED_MIN_START_SHARE = 0.1
/** ...up to this much: a long answer is no sign of a long wait. */
const NON_STREAMED_MAX_START_FLOOR_MS = 1_000
/**
 * One answer proves at most this many times the speed the buyer's record already counted for the seller (its
 * measured speed, or the default while it has none, and what its answers proved), so a single answer that came
 * back in no time (a cached or canned one) cannot make the seller look many times faster.
 */
const MAX_PROVEN_SPEED_STEP = 2
const LATENCY_EMA_ALPHA = 0.3
const MIN_THROUGHPUT_TOKENS = 20
const MAX_ENTRIES = 2_048
/** Entries not observed for a day carry no weight worth keeping. */
const RETENTION_MS = 24 * 60 * 60_000

export type SellerHealthStats = {
  /** Time-decayed count of successful requests. */
  successes: number
  /** Time-decayed count of failed requests. */
  failures: number
  /** When `successes`/`failures` were last decayed. */
  decayedAt: number
  /** Typical time until the answer starts, in ms. */
  firstTokenMs: number | null
  /**
   * Typical time until a streamed answer starts, in ms. Kept separate from
   * `firstTokenMs` so start times estimated for answers without a stream do
   * not displace directly measured streaming latency.
   */
  streamFirstTokenMs?: number | null
  /**
   * The same two start times for image and speech answers, kept apart from the text ones above: an image can
   * take a minute where text starts in a second, and the output tokens it bills say nothing of its speed. Null
   * until the buyer times one, so a record saved before they were kept apart is never read for media.
   */
  media?: SellerMediaTiming | null
  /** Typical output speed once the answer streams. */
  tokensPerSecond: number | null
  /**
   * Moving average of capped whole-answer throughput samples, including time
   * spent waiting for the answer to start. This estimate can fall as slower
   * samples arrive; route scoring uses it when it exceeds the otherwise
   * selected speed, except that streaming requests keep directly measured
   * streaming throughput when available.
   */
  provenTokensPerSecond?: number | null
  lastSuccessAt: number
  lastFailureAt: number
  lastFailureReason: string | null
}

/**
 * When a seller's image or speech answers come; see `SellerHealthStats.media`. `firstTokenMs` is the whole time of
 * answers without a stream, `streamFirstTokenMs` the time to the first frame of streamed ones (what the wait before
 * trying another seller reads), and `streamCompleteMs` the time to their end (what ranking reads: an early preview
 * frame says nothing of when the answer is done).
 */
export type SellerMediaTiming = { firstTokenMs: number | null; streamFirstTokenMs: number | null; streamCompleteMs: number | null }

export type SellerSuccessTiming = {
  /** Time until the answer started. For a non-streamed answer, the whole request. */
  firstTokenMs: number
  /** Time from the first frame to the end, for a streamed answer. */
  streamMs?: number
  outputTokens?: number
  streamed: boolean
  /** An image or speech answer: timed apart from text, and its output tokens give no speed. */
  media?: boolean
}

/**
 * What a success can be recorded with: its timing, where the first-token time is null when it is
 * unknown (the seller may have held the request for a payment). A text stream still gives its speed.
 */
export type SellerSuccessSample = Omit<SellerSuccessTiming, 'firstTokenMs'> & { firstTokenMs: number | null }

function emptyStats(now: number): SellerHealthStats {
  return {
    successes: 0,
    failures: 0,
    decayedAt: now,
    firstTokenMs: null,
    streamFirstTokenMs: null,
    media: null,
    tokensPerSecond: null,
    provenTokensPerSecond: null,
    lastSuccessAt: 0,
    lastFailureAt: 0,
    lastFailureReason: null,
  }
}

function ema(previous: number | null, sample: number): number {
  return previous === null ? sample : previous * (1 - LATENCY_EMA_ALPHA) + sample * LATENCY_EMA_ALPHA
}

/**
 * The media timings of a saved record. None for a record saved before media was timed apart (its text figures may
 * hold media), or one with no valid figure.
 */
function parseMediaTiming(raw: unknown): SellerMediaTiming | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const saved = raw as Record<string, unknown>
  const firstTokenMs = finiteNonNegative(saved.firstTokenMs) ? saved.firstTokenMs : null
  const streamFirstTokenMs = finiteNonNegative(saved.streamFirstTokenMs) ? saved.streamFirstTokenMs : null
  const streamCompleteMs = finiteNonNegative(saved.streamCompleteMs) ? saved.streamCompleteMs : null
  return firstTokenMs === null && streamFirstTokenMs === null && streamCompleteMs === null
    ? null
    : { firstTokenMs, streamFirstTokenMs, streamCompleteMs }
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function positiveThroughputOrNull(value: unknown): number | null {
  return finiteNonNegative(value) && value > 0 ? value : null
}

export function sellerHealthKey(peerId: string, serviceId: string | null | undefined): string {
  return `${peerId.trim().toLowerCase().replace(/^0x/, '')}|${(serviceId ?? '').trim().toLowerCase()}`
}

/** What one buyer has observed of every seller and model it used. */
export class SellerHealthBook {
  private readonly _entries = new Map<string, SellerHealthStats>()

  constructor(private readonly _halfLifeMs = SELLER_HEALTH_HALF_LIFE_MS) {}

  private _decayed(stats: SellerHealthStats, now: number): SellerHealthStats {
    const elapsed = now - stats.decayedAt
    if (elapsed <= 0) return stats
    const factor = 0.5 ** (elapsed / this._halfLifeMs)
    return { ...stats, successes: stats.successes * factor, failures: stats.failures * factor, decayedAt: now }
  }

  private _update(peerId: string, serviceId: string | null, now: number, apply: (stats: SellerHealthStats) => SellerHealthStats): void {
    const key = sellerHealthKey(peerId, serviceId)
    const current = this._entries.get(key)
    this._entries.delete(key)
    this._entries.set(key, apply(current ? this._decayed(current, now) : emptyStats(now)))
    if (this._entries.size > MAX_ENTRIES) {
      const oldest = this._entries.keys().next().value
      if (oldest !== undefined) this._entries.delete(oldest)
    }
  }

  recordSuccess(peerId: string, serviceId: string | null, now: number, timing?: SellerSuccessSample): void {
    this._update(peerId, serviceId, now, (stats) => {
      const next = { ...stats, successes: stats.successes + 1, lastSuccessAt: now }
      if (!timing) return next
      // Time to the first frame for a stream, or time to the full reply otherwise.
      const initialResponseMs = finiteNonNegative(timing.firstTokenMs) ? timing.firstTokenMs : null
      const streamMs = finiteNonNegative(timing.streamMs) ? timing.streamMs : null
      // The whole time of the answer: to the end of its stream, or of the reply without one.
      const wholeMs = timing.streamed
        ? (initialResponseMs !== null && streamMs !== null ? initialResponseMs + streamMs : null)
        : initialResponseMs
      if (timing.media) {
        // A stream's first frame can come long before the media is done, so it never stands for the whole time
        // of an answer without a stream: each kind of answer keeps its own figure.
        if (initialResponseMs === null) return next
        const media = stats.media ?? { firstTokenMs: null, streamFirstTokenMs: null, streamCompleteMs: null }
        if (!timing.streamed) {
          next.media = { ...media, firstTokenMs: ema(media.firstTokenMs, initialResponseMs) }
          return next
        }
        next.media = {
          ...media,
          streamFirstTokenMs: ema(media.streamFirstTokenMs, initialResponseMs),
          streamCompleteMs: wholeMs === null ? media.streamCompleteMs : ema(media.streamCompleteMs, wholeMs),
        }
        return next
      }
      const outputTokens = finiteNonNegative(timing.outputTokens) ? timing.outputTokens : 0
      // The answer's tokens over its whole time are a speed the seller at
      // least reached, since part of that time was the wait for the start.
      const provenSample = throughputSample(outputTokens, wholeMs)
      if (provenSample !== null) {
        const most = MAX_PROVEN_SPEED_STEP * wholeAnswerTokensPerSecond(stats)
        next.provenTokensPerSecond = ema(stats.provenTokensPerSecond ?? null, Math.min(provenSample, most))
      }
      if (timing.streamed) {
        if (initialResponseMs !== null) {
          next.firstTokenMs = ema(stats.firstTokenMs, initialResponseMs)
          next.streamFirstTokenMs = ema(stats.streamFirstTokenMs ?? null, initialResponseMs)
        }
        const measuredSample = throughputSample(outputTokens, streamMs)
        if (measuredSample !== null) next.tokensPerSecond = ema(stats.tokensPerSecond, measuredSample)
      } else if (wholeMs !== null) {
        // Only the whole time is known: take out the generation time, at the speed this answer has just
        // updated, to estimate when it started. Where that leaves nothing, a share of the answer counts.
        const generationMs = estimateGenerationMs(outputTokens, wholeAnswerTokensPerSecond(next))
        const leastStartMs = Math.min(wholeMs * NON_STREAMED_MIN_START_SHARE, NON_STREAMED_MAX_START_FLOOR_MS)
        next.firstTokenMs = ema(stats.firstTokenMs, Math.max(leastStartMs, wholeMs - generationMs))
      }
      return next
    })
  }

  /** `weight` lets a failure that can only be the seller's (a forged receipt) count for more than one. */
  recordFailure(peerId: string, serviceId: string | null, now: number, reason: string, weight = 1): void {
    this._update(peerId, serviceId, now, (stats) => ({
      ...stats,
      failures: stats.failures + Math.max(0, weight),
      lastFailureAt: now,
      lastFailureReason: reason,
    }))
  }

  /** A failure that applies to every model the seller serves (e.g. a forged receipt) when the model is unknown. */
  recordSellerFailure(peerId: string, now: number, reason: string, weight = 1): void {
    const prefix = sellerHealthKey(peerId, null)
    let matched = false
    for (const key of [...this._entries.keys()]) {
      if (!key.startsWith(prefix)) continue
      const [, serviceId] = key.split('|')
      this.recordFailure(peerId, serviceId ?? null, now, reason, weight)
      matched = true
    }
    if (!matched) this.recordFailure(peerId, null, now, reason, weight)
  }

  /**
   * Decayed view of one seller's model. For a model the buyer has not used
   * with this seller yet, what it saw on the seller's other models counts at
   * half weight: a seller rejecting every request on one model usually does
   * on the next. Speed is per model and is not carried over. `exactOnly`
   * gives null instead, for a model the buyer has no record of its own on.
   */
  stats(peerId: string, serviceId: string | null, now: number, { exactOnly = false }: { exactOnly?: boolean } = {}): SellerHealthStats | null {
    const exact = this._entries.get(sellerHealthKey(peerId, serviceId))
    if (exact) return this._decayed(exact, now)
    if (exactOnly) return null
    const prefix = sellerHealthKey(peerId, null)
    let sellerWide: SellerHealthStats | null = null
    for (const [key, entry] of this._entries) {
      if (!key.startsWith(prefix)) continue
      const decayed = this._decayed(entry, now)
      sellerWide ??= { ...emptyStats(now) }
      sellerWide.successes += decayed.successes * SELLER_WIDE_WEIGHT
      sellerWide.failures += decayed.failures * SELLER_WIDE_WEIGHT
      if (decayed.lastSuccessAt > sellerWide.lastSuccessAt) sellerWide.lastSuccessAt = decayed.lastSuccessAt
      if (decayed.lastFailureAt > sellerWide.lastFailureAt) {
        sellerWide.lastFailureAt = decayed.lastFailureAt
        sellerWide.lastFailureReason = decayed.lastFailureReason
      }
    }
    return sellerWide
  }

  /** Whether the buyer has its own record of this seller on this model (not one borrowed from its other models). */
  hasRecord(peerId: string, serviceId: string | null): boolean {
    return this._entries.has(sellerHealthKey(peerId, serviceId))
  }

  entries(now: number): Array<{ peerId: string; serviceId: string | null; stats: SellerHealthStats }> {
    return [...this._entries.entries()].map(([key, stats]) => {
      const [peerId, serviceId] = key.split('|')
      return { peerId: peerId!, serviceId: serviceId || null, stats: this._decayed(stats, now) }
    })
  }

  /** Forget a seller entirely, e.g. when an operator asks to give it another chance. */
  forget(peerId: string): void {
    const prefix = sellerHealthKey(peerId, null)
    for (const key of [...this._entries.keys()]) if (key.startsWith(prefix)) this._entries.delete(key)
  }

  serialize(now: number): Array<[string, SellerHealthStats]> {
    return [...this._entries.entries()]
      .filter(([, stats]) => now - Math.max(stats.lastSuccessAt, stats.lastFailureAt) < RETENTION_MS)
      .map(([key, stats]) => [key, this._decayed(stats, now)])
  }

  /** Restore persisted entries, dropping anything malformed or from the future. */
  static parse(raw: unknown, now: number, halfLifeMs = SELLER_HEALTH_HALF_LIFE_MS): SellerHealthBook {
    const book = new SellerHealthBook(halfLifeMs)
    if (!Array.isArray(raw)) return book
    for (const item of raw.slice(-MAX_ENTRIES)) {
      if (!Array.isArray(item) || typeof item[0] !== 'string' || !item[0].includes('|')) continue
      const value = item[1] as Partial<SellerHealthStats> | null
      if (!value || typeof value !== 'object') continue
      const decayedAt = finiteNonNegative(value.decayedAt) ? Math.min(value.decayedAt, now) : now
      const lastSuccessAt = finiteNonNegative(value.lastSuccessAt) ? Math.min(value.lastSuccessAt, now) : 0
      const lastFailureAt = finiteNonNegative(value.lastFailureAt) ? Math.min(value.lastFailureAt, now) : 0
      if (now - Math.max(lastSuccessAt, lastFailureAt) >= RETENTION_MS) continue
      const firstTokenMs = finiteNonNegative(value.firstTokenMs) ? value.firstTokenMs : null
      const tokensPerSecond = positiveThroughputOrNull(value.tokensPerSecond)
      // A record saved before stream starts were kept apart holds them inside `firstTokenMs` only. A measured
      // speed says the seller streamed, so its stream start goes on from that figure: the next stream then
      // moves the timeout for a streamed answer a step, and does not replace it.
      const streamFirstTokenMs = value.streamFirstTokenMs === undefined && tokensPerSecond !== null
        ? firstTokenMs
        : finiteNonNegative(value.streamFirstTokenMs) ? value.streamFirstTokenMs : null
      book._entries.set(item[0], {
        successes: finiteNonNegative(value.successes) ? Math.min(value.successes, 1e6) : 0,
        failures: finiteNonNegative(value.failures) ? Math.min(value.failures, 1e6) : 0,
        decayedAt,
        firstTokenMs,
        streamFirstTokenMs,
        media: parseMediaTiming(value.media),
        tokensPerSecond,
        provenTokensPerSecond: positiveThroughputOrNull(value.provenTokensPerSecond),
        lastSuccessAt,
        lastFailureAt,
        lastFailureReason: typeof value.lastFailureReason === 'string' ? value.lastFailureReason.slice(0, 200) : null,
      })
    }
    return book
  }
}

export function successProbability(stats: SellerHealthStats | null, prior = SELLER_SUCCESS_PRIOR): number {
  const successes = stats?.successes ?? 0
  const failures = stats?.failures ?? 0
  return (successes + SELLER_HEALTH_PRIOR_WEIGHT * prior) / (successes + failures + SELLER_HEALTH_PRIOR_WEIGHT)
}

/** Size and delivery mode of the request being routed, for weighing price against time. */
export type RouteRequestShape = {
  inputTokens: number
  outputTokens: number
  streamed?: boolean
  /**
   * An image or speech request: timed on the seller's media answers alone, and its output tokens are a billing
   * figure that takes no time of its own.
   */
  media?: boolean
}

export type AdaptiveRouteInput = {
  peerId: string
  serviceId: string | null
  inputUsdPerMillion: number | null
  outputUsdPerMillion: number | null
  /** A flat price per request (e.g. per image) that replaces token pricing. */
  requestUsd?: number | null
  coolingDown: boolean
  /**
   * The buyer already has an open payment channel with this seller, or the
   * seller is free. Unknown (undefined) disables the reserve-aware rules.
   */
  channelOpen?: boolean
  /**
   * This buyer already has as many requests in flight with the seller as it
   * advertises it can take: another one would queue. Tried after sellers
   * with room, never drawn for spreading.
   */
  saturated?: boolean
  /** How the seller says this model served all its buyers lately (its signed metadata). */
  reported?: ReportedPerformance | null
}

/** The seller-announced figures routing uses; see `ServicePerformance`. */
export type ReportedPerformance = {
  requests: number
  successRate: number
  firstTokenMsP50?: number
  tokensPerSecondP50?: number
}

/** The success prior for a seller: its reported rate when it covers enough requests, else the default. */
export function reportedSuccessPrior(reported: ReportedPerformance | null | undefined): number | null {
  if (!reported || reported.requests < MIN_REPORTED_REQUESTS || !Number.isFinite(reported.successRate)) return null
  return Math.min(MAX_REPORTED_SUCCESS_PRIOR, Math.max(0, reported.successRate))
}

export type AdaptiveRouteScore = {
  successProbability: number
  expectedSeconds: number
  /** Price of one attempt at this request, in USD; null when the seller advertises no price. */
  expectedPriceUsd: number | null
  /** Expected cost of one successful answer, price and time together, in USD. Lower is better. */
  score: number
  unhealthy: boolean
  /** Not observed within `SELLER_STALE_AFTER_MS`, or never. */
  stale: boolean
  stats: SellerHealthStats | null
  /**
   * The buyer's own figures for this request: when the seller's answers start (what latency sorting and the console
   * show; `expectedSeconds` counts a streamed image or speech answer until its end instead), and its speed. Null
   * where the buyer has none of its own.
   */
  observedFirstTokenMs: number | null
  observedTokensPerSecond: number | null
}

export type NetworkSpeed = { firstTokenMs: number; tokensPerSecond: number }

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/**
 * When the buyer saw the seller's answers start, what the wait before trying another seller reads. A streamed request
 * reads a measured stream start when it has one, and otherwise the time of whole answers, which is never shorter. A
 * request without a stream never reads a stream start. An image or speech request reads media answers only, never text.
 */
function observedFirstTokenMs(stats: SellerHealthStats | null, { streamed = false, media = false }: TimingMode = {}): number | null {
  const timing = media ? stats?.media : stats
  return (streamed ? timing?.streamFirstTokenMs : null) ?? timing?.firstTokenMs ?? null
}

/** Which of a seller's timings a request reads: of streamed or whole answers, of text or of media. */
type TimingMode = Pick<RouteRequestShape, 'streamed' | 'media'>

/**
 * The observed time ranking counts before the answer's generation: for a streamed image or speech answer, until its
 * end, as the time of a whole one would (a seller whose preview frame comes first can finish last). Everything else
 * counts its start, as `observedFirstTokenMs`; text then adds its generation time from the seller's speed.
 */
function observedRankingMs(stats: SellerHealthStats | null, mode: TimingMode = {}): number | null {
  if (mode.media && mode.streamed) return stats?.media?.streamCompleteMs ?? stats?.media?.firstTokenMs ?? null
  return observedFirstTokenMs(stats, mode)
}

/**
 * The buyer's own speed for a seller, or null where `fallback` (the speed it reports, or the network's typical
 * one) counts instead. A streamed request counts the speed measured on the seller's streams. Any other request,
 * and a seller with no streams yet, counts the speed its whole answers prove when that is higher than the
 * measured speed, or than `fallback` while there is none: a lower one says nothing against either.
 */
function observedTokensPerSecond(stats: SellerHealthStats | null, streamed: boolean, fallback: number): number | null {
  const measured = stats?.tokensPerSecond ?? null
  if (streamed && measured !== null) return measured
  const proven = stats?.provenTokensPerSecond ?? 0
  return proven > (measured ?? fallback) ? proven : measured
}

/** The speed the buyer's own record gives a seller's whole answers: the default until it has measured or proved one. */
function wholeAnswerTokensPerSecond(stats: SellerHealthStats): number {
  return observedTokensPerSecond(stats, false, DEFAULT_TOKENS_PER_SECOND) ?? DEFAULT_TOKENS_PER_SECOND
}

/** Tokens a second over a time, for an answer long enough to tell; null otherwise. */
function throughputSample(outputTokens: number, durationMs: number | null): number | null {
  return outputTokens >= MIN_THROUGHPUT_TOKENS && durationMs !== null && durationMs > 0
    ? outputTokens / (durationMs / 1000)
    : null
}

/** Typical speed among sellers the buyer has measured, used for sellers it has not. */
export function networkSpeed(stats: Array<SellerHealthStats | null>, mode: TimingMode = {}): NetworkSpeed {
  return {
    firstTokenMs: median(stats.flatMap((entry) => {
      const ms = observedRankingMs(entry, mode)
      return ms != null ? [ms] : []
    })) ?? DEFAULT_FIRST_TOKEN_MS,
    // Image and speech requests count no generation time, so they read no text speed.
    tokensPerSecond: mode.media
      ? DEFAULT_TOKENS_PER_SECOND
      : median(stats.flatMap((entry) => entry?.tokensPerSecond != null ? [entry.tokensPerSecond] : [])) ?? DEFAULT_TOKENS_PER_SECOND,
  }
}

export function scoreAdaptiveRoute(
  input: AdaptiveRouteInput,
  stats: SellerHealthStats | null,
  shape: RouteRequestShape,
  network: NetworkSpeed,
  now: number,
  timeValueUsdPerSecond = DEFAULT_TIME_VALUE_USD_PER_SECOND,
): AdaptiveRouteScore {
  const probability = successProbability(stats, reportedSuccessPrior(input.reported) ?? SELLER_SUCCESS_PRIOR)
  // A streamed media answer counts until its end; what is shown and sorted as the seller's latency stays its start.
  const ownRankingMs = observedRankingMs(stats, shape)
  // The first-token time a seller reports is timed on generated text, so it says nothing of when media comes.
  const reportedFirstTokenMs = shape.media ? undefined : input.reported?.firstTokenMsP50
  const rankingMs = ownRankingMs ?? reportedFirstTokenMs ?? network.firstTokenMs
  let ownTokensPerSecond: number | null = null
  let generationSeconds = 0
  if (!shape.media) {
    const fallbackSpeed = input.reported?.tokensPerSecondP50 ?? network.tokensPerSecond
    ownTokensPerSecond = observedTokensPerSecond(stats, shape.streamed === true, fallbackSpeed)
    generationSeconds = shape.outputTokens / Math.max(1, ownTokensPerSecond ?? fallbackSpeed)
  }
  const expectedSeconds = rankingMs / 1000 + generationSeconds
    + (input.channelOpen === false ? NEW_RESERVE_SECONDS : 0)
  const expectedPriceUsd = finiteNonNegative(input.requestUsd)
    ? input.requestUsd
    : input.inputUsdPerMillion !== null && input.outputUsdPerMillion !== null
      ? (shape.inputTokens * input.inputUsdPerMillion + shape.outputTokens * input.outputUsdPerMillion) / 1_000_000
      : null
  // Sellers with no advertised price rank after priced ones (see the ordering);
  // among themselves, count them at a dollar per million tokens.
  const pricePart = expectedPriceUsd ?? (shape.inputTokens + shape.outputTokens) / 1_000_000
  const lastObservedAt = Math.max(stats?.lastSuccessAt ?? 0, stats?.lastFailureAt ?? 0)
  return {
    successProbability: probability,
    expectedSeconds,
    expectedPriceUsd,
    score: (pricePart + timeValueUsdPerSecond * expectedSeconds) / Math.max(probability, 0.01),
    unhealthy: probability < UNHEALTHY_SUCCESS_PROBABILITY,
    stale: now - lastObservedAt >= SELLER_STALE_AFTER_MS,
    stats,
    observedFirstTokenMs: observedFirstTokenMs(stats, shape),
    observedTokensPerSecond: ownTokensPerSecond,
  }
}

export type AdaptiveOrderOptions = {
  now: number
  /**
   * Stable key of the conversation this request belongs to. The same key
   * picks the same seller from the shared pool every time, so a seller keeps
   * the conversation's prompt cache; different conversations still spread.
   */
  affinityKey?: string | null
  /** Uniform [0, 1). Injected so tests are deterministic. */
  random?: () => number
  timeValueUsdPerSecond?: number
  spreadTolerance?: number
  explorationRate?: number
}

export type AdaptiveOrder<T> = {
  ordered: T[]
  scores: Map<T, AdaptiveRouteScore>
  /** Sellers sharing traffic for this request (the first one was drawn from them). */
  pool: T[]
  /** Set when this request probes a seller with no recent data. */
  explored: T | null
}

/**
 * Order candidates for one request. Ready, healthy sellers come first: one is
 * drawn from those within `spreadTolerance` of the best expected cost,
 * weighted toward the cheapest; the rest follow by expected cost. Unhealthy
 * sellers follow, then sellers cooling down. With `explorationRate`, a seller
 * the buyer has no recent data on goes first instead, with the usual order
 * behind it as the fallback.
 */
export function orderAdaptiveRoutes<T>(
  candidates: T[],
  input: (candidate: T) => AdaptiveRouteInput,
  book: SellerHealthBook,
  shape: RouteRequestShape,
  options: AdaptiveOrderOptions,
): AdaptiveOrder<T> {
  const { now } = options
  const random = options.random ?? Math.random
  const tolerance = options.spreadTolerance ?? SELLER_SPREAD_TOLERANCE
  const explorationRate = options.explorationRate ?? SELLER_EXPLORATION_RATE
  const inputs = new Map(candidates.map((candidate) => [candidate, input(candidate)]))
  const stats = new Map(candidates.map((candidate) => {
    const { peerId, serviceId } = inputs.get(candidate)!
    return [candidate, book.stats(peerId, serviceId, now)]
  }))
  const network = networkSpeed([...stats.values()], shape)
  const scores = new Map(candidates.map((candidate) => [
    candidate,
    scoreAdaptiveRoute(inputs.get(candidate)!, stats.get(candidate)!, shape, network, now, options.timeValueUsdPerSecond),
  ]))

  // Priced sellers first, then by expected cost; ties keep the incoming order.
  const position = new Map(candidates.map((candidate, index) => [candidate, index]))
  const byScore = (a: T, b: T): number => Number(scores.get(a)!.expectedPriceUsd === null) - Number(scores.get(b)!.expectedPriceUsd === null)
    || scores.get(a)!.score - scores.get(b)!.score
    || position.get(a)! - position.get(b)!
  const cooling = candidates.filter((candidate) => inputs.get(candidate)!.coolingDown).sort(byScore)
  const ready = candidates.filter((candidate) => !inputs.get(candidate)!.coolingDown)
  const saturated = (candidate: T): boolean => inputs.get(candidate)!.saturated === true
  const healthy = ready.filter((candidate) => !scores.get(candidate)!.unhealthy)
    .sort((a, b) => Number(saturated(a)) - Number(saturated(b)) || byScore(a, b))
  const unhealthy = ready.filter((candidate) => scores.get(candidate)!.unhealthy).sort(byScore)

  const leader = healthy[0]
  const best = leader ? scores.get(leader)!.score : null
  const leaderPriced = leader ? scores.get(leader)!.expectedPriceUsd !== null : false
  let pool = best === null ? [] : healthy.filter((candidate) => scores.get(candidate)!.score <= best * (1 + tolerance)
    && (scores.get(candidate)!.expectedPriceUsd !== null) === leaderPriced
    && saturated(candidate) === saturated(leader!))
  // Spreading must not open payment channels for its own sake: share traffic
  // among sellers the buyer already pays, and only reserve on a new seller
  // when it is the best choice outright (or failover needs it).
  const channelOpen = (candidate: T): boolean | undefined => inputs.get(candidate)!.channelOpen
  if (pool.some((candidate) => channelOpen(candidate) === false)) {
    const open = pool.filter((candidate) => channelOpen(candidate) !== false)
    pool = open.length > 0 ? open : pool.slice(0, 1)
  }
  let ordered = [...healthy, ...unhealthy, ...cooling]
  if (pool.length > 0) {
    // Weight 1/score²: twice as expensive gets a quarter of the traffic. The
    // pool may no longer hold the leader (it needed a new channel), so even a
    // single remaining seller goes first.
    const weights = pool.map((candidate) => 1 / Math.max(scores.get(candidate)!.score, 1e-9) ** 2)
    const picked = pool.length === 1
      ? pool[0]!
      : options.affinityKey
        ? rendezvousPick(pool, weights, (candidate) => inputs.get(candidate)!.peerId, options.affinityKey)
        : weightedPick(pool, weights, random())
    ordered = [picked, ...ordered.filter((candidate) => candidate !== picked)]
  }

  let explored: T | null = null
  // Probes are separate requests, never a turn of an ongoing conversation
  // (that would move it off its cached seller), never open a channel, and
  // never go to a seller already at its concurrency limit.
  if (pool.length > 0 && !options.affinityKey && explorationRate > 0 && random() < explorationRate) {
    explored = ready.filter((candidate) => !pool.includes(candidate) && scores.get(candidate)!.stale
      && channelOpen(candidate) !== false && !saturated(candidate)).sort(byScore)[0] ?? null
    if (explored) ordered = [explored, ...ordered.filter((candidate) => candidate !== explored)]
  }
  return { ordered, scores, pool, explored }
}

function weightedPick<T>(pool: T[], weights: number[], draw: number): T {
  let remaining = draw * weights.reduce((sum, weight) => sum + weight, 0)
  for (const [index, weight] of weights.entries()) {
    remaining -= weight
    if (remaining < 0) return pool[index]!
  }
  return pool[pool.length - 1]!
}

/** FNV-1a over the key and seller, mapped to (0, 1]. */
function stableUnit(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return (hash + 1) / 0x1_0000_0001
}

/**
 * Weighted rendezvous hashing: each conversation maps to one seller, with
 * sellers' shares proportional to their weights. When the pool changes, only
 * the conversations of a seller that left (or the share a newcomer takes)
 * move; everyone else stays where their cache is.
 */
function rendezvousPick<T>(pool: T[], weights: number[], peerId: (candidate: T) => string, key: string): T {
  let best: T = pool[0]!
  let bestScore = Number.NEGATIVE_INFINITY
  for (const [index, candidate] of pool.entries()) {
    const score = Math.log(stableUnit(`${key}|${peerId(candidate)}`)) / weights[index]!
    if (score > bestScore) { bestScore = score; best = candidate }
  }
  return best
}

/**
 * How long to wait for a seller to start answering before trying the next
 * one: four times what it usually takes, never under 30 s or over 2 min.
 * Null when the buyer has too little data on the seller to judge. An image or
 * speech request (`media`) is timed on the seller's media answers alone.
 * Pass the buyer's own record of the seller on this model (`stats()` with `exactOnly`): counts borrowed from its
 * other models carry no timings, and would give a media request the 2 min a known seller gets.
 */
export function adaptiveFirstTokenTimeoutMs(
  stats: SellerHealthStats | null,
  expectedOutputTokens: number,
  streamed: boolean,
  { media = false }: { media?: boolean } = {},
): number | null {
  if (!stats || stats.successes < 2) return null
  const firstTokenMs = observedFirstTokenMs(stats, { streamed, media })
  // A seller the buyer knows but has not timed this kind of media from (its record may predate media timings)
  // still gets the longest wait, so one that stalls does not hold the request until the transport gives up.
  if (firstTokenMs === null) return media ? MAX_ADAPTIVE_TIMEOUT_MS : null
  // A timeout that is too short fails an answer that would have come, and the
  // expected tokens are a guess: count only a speed measured on streams, not
  // the higher one the seller's answers may prove. A buffered media request keeps
  // the allowance at the default speed, never the seller's text speed: it is no
  // measured generation time.
  const tokensPerSecond = (media ? null : stats.tokensPerSecond) ?? DEFAULT_TOKENS_PER_SECOND
  const bufferedAllowanceMs = streamed ? 0 : estimateGenerationMs(expectedOutputTokens, tokensPerSecond)
  return Math.round(Math.min(MAX_ADAPTIVE_TIMEOUT_MS, Math.max(30_000, 4 * (firstTokenMs + bufferedAllowanceMs))))
}

/** How long an answer's tokens take to generate at a speed. */
function estimateGenerationMs(outputTokens: number, tokensPerSecond: number): number {
  return (outputTokens / tokensPerSecond) * 1000
}
