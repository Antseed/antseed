import type { PeerInfo } from '../types/peer.js';
import { nextRotationOffset, rotateHead, tiedSellerSignature } from '../routing/rotation.js';

export const MISSING_CACHED_INPUT_PRICE_REPUTATION_MULTIPLIER = 0.5;
/** A service with a live on-chain DIFF verification verdict keeps 10% of its reputation. */
export const DIFF_VERIFICATION_REPUTATION_MULTIPLIER = 0.1;

export type ModelReputationSource = {
  /** Buyer-computed trust score (0-100). */
  onChainReputationScore?: number | null;
  /** Seller-reported score; only used when the buyer has not scored the peer. */
  reputationScore?: number | null;
};

/**
 * How long a verification read stays usable. The node reuses its last good
 * read for this long when the contract can't be read, and a DIFF list older
 * than this counts for nothing wherever it was carried or saved, so every
 * buyer surface fails open after the same 15 minutes.
 */
export const VERIFICATION_STATUS_STALE_MAX_MS = 15 * 60_000;

/** How far ahead of this buyer's clock a time still counts: of a read, and of an announcement in discovery (`peer-lookup.ts`). */
export const MAX_CLOCK_AHEAD_MS = 5 * 60_000;

/** Whether `at` is too far ahead of the clock to count: a clock error, or the clock was set back since. */
export function isAheadOfClock(at: number, nowMs: number): boolean {
  return !(at <= nowMs + MAX_CLOCK_AHEAD_MS);
}

/**
 * The time to keep for a read made at `at`: 0 when it is too far ahead of the clock. What the read said stays, but it must
 * not look newer than a later one, or fresh, once the clock comes near its time.
 */
export function countedReadTime(at: number, nowMs: number): number {
  return isAheadOfClock(at, nowMs) ? 0 : at;
}

/** Whether a read made at `fetchedAt` is younger than `maxAgeMs`. The clock can have stepped back a little since; a time further ahead is a clock error. */
export function isRecentRead(fetchedAt: number, nowMs: number, maxAgeMs: number): boolean {
  return !isAheadOfClock(fetchedAt, nowMs) && nowMs - fetchedAt < maxAgeMs;
}

/**
 * Whether a read made at `at` replaces the one known from `knownAt`: the later one counts, whichever ended first. A time
 * further ahead than MAX_CLOCK_AHEAD_MS is a clock error: it does not count, and holds nothing back.
 */
export function replacesKnownRead(at: number | null | undefined, knownAt: number | null | undefined, nowMs: number): boolean {
  return typeof at === 'number' && !isAheadOfClock(at, nowMs) && (typeof knownAt !== 'number' || isAheadOfClock(knownAt, nowMs) || at >= knownAt);
}

/** Whether a verification read made at `fetchedAt` still counts. */
export function isLiveVerificationRead(fetchedAt: number | null | undefined, nowMs: number): fetchedAt is number {
  return typeof fetchedAt === 'number' && isRecentRead(fetchedAt, nowMs, VERIFICATION_STATUS_STALE_MAX_MS);
}

export type VerificationDiffSource = {
  /** Services (verification keys) with a live DIFF verdict. See `verificationServiceKey`. */
  onChainDiffServices?: readonly string[] | null;
  /** Services (verification keys) with a live SAME verdict. */
  onChainSameServices?: readonly string[] | null;
  /** Unix ms of the verification read behind `onChainDiffServices`; without it the list counts for nothing. */
  onChainVerificationFetchedAt?: number | null;
  /** Each check with its own time. When set it counts instead of the lists above, which have one time for all. */
  onChainAgentVerdicts?: PeerInfo['onChainAgentVerdicts'] | null;
  /** The agent id the seller uses now: a SAME verdict of another one does not count. */
  onChainAgentId?: number | null;
};

function finiteScore(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The buyer's trust score when available, otherwise the seller-reported score. */
export function normalizedModelReputationScore(source: ModelReputationSource): number | null {
  return finiteScore(source.onChainReputationScore) ?? finiteScore(source.reputationScore);
}

/**
 * The service name exactly as `AntseedVerificationResults` hashes it
 * (`keccak256(lowercase(trim(service)))`), so a verdict only ever matches the
 * service it was given for.
 */
export function verificationServiceKey(serviceId: string): string {
  return serviceId.trim().toLowerCase();
}

/**
 * Whether the seller's offer of `serviceId` has a live on-chain DIFF
 * verification verdict, judged from a read at most
 * VERIFICATION_STATUS_STALE_MAX_MS old. A missing or older read fails open.
 */
export function hasLiveDiffVerdict(
  source: VerificationDiffSource | null | undefined,
  serviceId: string,
  nowMs: number = Date.now(),
): boolean {
  return source?.onChainAgentVerdicts
    ? hasLiveCheck(source.onChainAgentVerdicts, 'diff', serviceId, nowMs)
    : hasLiveServiceVerdict(source?.onChainDiffServices, source?.onChainVerificationFetchedAt, serviceId, nowMs);
}

/** Whether a check of `serviceId` that still counts gave `verdict`. */
function hasLiveCheck(reads: NonNullable<PeerInfo['onChainAgentVerdicts']>, verdict: 'diff' | 'same', serviceId: string, nowMs: number): boolean {
  const key = verificationServiceKey(serviceId);
  return reads.some((read) => read.services.some((check) => check.service === key && check.verdict === verdict && isLiveVerificationRead(check.fetchedAt, nowMs)));
}

/** Whether `serviceId` is in a verdict list from a read at most VERIFICATION_STATUS_STALE_MAX_MS old. */
function hasLiveServiceVerdict(
  services: readonly string[] | null | undefined,
  fetchedAt: number | null | undefined,
  serviceId: string,
  nowMs: number,
): boolean {
  if (!Array.isArray(services) || services.length === 0) return false;
  if (!isLiveVerificationRead(fetchedAt, nowMs)) return false;
  const key = verificationServiceKey(serviceId);
  return key.length > 0 && services.includes(key);
}

/**
 * Whether the seller's offer of `serviceId` has a live on-chain SAME
 * verification verdict, under the same freshness rule as `hasLiveDiffVerdict`.
 * A live DIFF verdict on it, also of an earlier agent id, goes first.
 */
export function hasLiveSameVerdict(
  source: VerificationDiffSource | null | undefined,
  serviceId: string,
  nowMs: number = Date.now(),
): boolean {
  if (!source?.onChainAgentVerdicts) return hasLiveServiceVerdict(source?.onChainSameServices, source?.onChainVerificationFetchedAt, serviceId, nowMs);
  const { onChainAgentId: agentId } = source;
  const own = source.onChainAgentVerdicts.filter((read) => typeof agentId !== 'number' || read.agentId === agentId);
  return hasLiveCheck(own, 'same', serviceId, nowMs) && !hasLiveDiffVerdict(source, serviceId, nowMs);
}

/** The live verification verdict of one offer: 'diff', 'same' or null when there is none or the read is stale. */
export function liveVerificationVerdict(
  source: VerificationDiffSource | null | undefined,
  serviceId: string,
  nowMs: number = Date.now(),
): 'diff' | 'same' | null {
  if (hasLiveDiffVerdict(source, serviceId, nowMs)) return 'diff';
  if (hasLiveSameVerdict(source, serviceId, nowMs)) return 'same';
  return null;
}

/**
 * Apply model-specific adjustments to a normalized reputation:
 * - pricing completeness: a paid offer without a cached-input price, for a
 *   model other sellers price cache reads on, keeps half. Free offers are
 *   complete even when cached-input pricing is omitted.
 * - verification: an offer with a live DIFF verdict keeps 10%, free or not.
 * The multipliers compound. Missing reputation stays `null`.
 */
export function effectiveModelReputationScore(
  reputation: number | null,
  hasCachedInputPricing: boolean,
  modelHasCachedInputPricing: boolean,
  isFreeOffer = false,
  hasDiffVerdict = false,
): number | null {
  if (reputation === null) return null;
  let score = reputation;
  if (!isFreeOffer && modelHasCachedInputPricing && !hasCachedInputPricing) {
    score *= MISSING_CACHED_INPUT_PRICE_REPUTATION_MULTIPLIER;
  }
  if (hasDiffVerdict) score *= DIFF_VERIFICATION_REPUTATION_MULTIPLIER;
  return score;
}

export function compareEffectiveModelReputation(
  a: { effectiveReputationScore?: number | null; peerId: string },
  b: { effectiveReputationScore?: number | null; peerId: string },
): number {
  return (b.effectiveReputationScore ?? -1) - (a.effectiveReputationScore ?? -1)
    || a.peerId.localeCompare(b.peerId);
}

const reputationHeadRotation = new Map<string, number>();

function reputationSortKey(score: number | null | undefined): number {
  return finiteScore(score) ?? -1;
}

function reputationPoolKey<T extends { peerId: string }>(
  ordered: T[],
  group: number,
  key: string | undefined,
): string {
  const sellers = tiedSellerSignature(ordered, group, (entry) => entry.peerId);
  if (key && key.length > 0) return sellers.length > 0 ? `key:${key}\n${sellers}` : `key:${key}`;
  return sellers.length > 0 ? `peers:${sellers}` : 'default';
}

/**
 * Rotate the leading run of equal reputation, starting in peer id order.
 * `advance: false` peeks the next seller, which a route preview uses so it does
 * not spend the turn a live request should take. A model key is combined with
 * the tied seller ids, so one model does not share a counter across different
 * seller pools, and two models that share sellers do not move each other.
 */
export function rotateEqualReputationHead<
  T extends { peerId: string; effectiveReputationScore?: number | null },
>(
  ordered: T[],
  options?: { advance?: boolean; key?: string },
): T[] {
  if (ordered.length < 2) return ordered;
  const firstKey = reputationSortKey(ordered[0]?.effectiveReputationScore);
  let group = 1;
  while (group < ordered.length && reputationSortKey(ordered[group]?.effectiveReputationScore) === firstKey) {
    group += 1;
  }
  if (group < 2) return ordered;
  const pool = reputationPoolKey(ordered, group, options?.key);
  const offset = nextRotationOffset(reputationHeadRotation, pool, group, options?.advance !== false, 0);
  return rotateHead(ordered, group, offset);
}
