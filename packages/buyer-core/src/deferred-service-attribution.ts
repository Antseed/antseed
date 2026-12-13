import { MAX_METADATA_SERVICES } from '@antseed/protocol/signatures';

/**
 * Per-service spend clipped when a response was counted above the signed
 * cumulative, FIFO. `service: null` is the dedicated overflow bucket for
 * clipped entries past `MAX_DEFERRED_NAMED_SERVICES`, draining directly into
 * `OTHER_SERVICES_METADATA_ID` rather than any real named service.
 */
export type DeferredServiceAttributionEntry = { service: string | null; amount: bigint };
export type DeferredServiceAttributionQueue = DeferredServiceAttributionEntry[];

/** Non-amount usage counters for responses counted without advancing signed metadata. */
export interface DeferredUsageDelta {
  inputTokens: bigint;
  cachedInputTokens: bigint;
  outputTokens: bigint;
  requests: bigint;
  outputImages: bigint;
  videoGenerations: bigint;
  videoSeconds: bigint;
  inputCharacters: bigint;
}

/**
 * Per-service pending usage delta persisted alongside deferred spend when a
 * response is counted without advancing signed metadata (e.g. inside signed
 * headroom or at a reserve ceiling).
 *
 * - `service: string` drains into top-level counters and that named service row.
 * - `service: null, overflow: true` drains into top-level counters and
 *   `OTHER_SERVICES_METADATA_ID` (keeping persisted entries bounded to
 *   `MAX_DEFERRED_NAMED_SERVICES` named entries + 1 overflow entry).
 * - `service: null, overflow?: false` drains into top-level counters only
 *   (responses with no service name or when per-service metadata is disabled).
 */
export interface DeferredServiceUsageEntry extends DeferredUsageDelta {
  service: string | null;
  overflow?: boolean;
}

export type DeferredPendingUsageQueue = DeferredServiceUsageEntry[];

export type DeferredAttributionState = {
  queue: readonly DeferredServiceAttributionEntry[];
  pendingUsage?: readonly DeferredServiceUsageEntry[];
  verifiedCost: bigint;
  priceMismatchExcess: bigint;
};

export interface DecodedDeferredServiceAttribution {
  entries: DeferredServiceAttributionQueue;
  pendingUsage: DeferredPendingUsageQueue;
  cumulative: bigint;
  verifiedCost?: bigint;
  priceMismatchExcess?: bigint;
}

/** Matches `boundServiceMetadata` / `withServiceMetadata`: 31 FIFO prefix entries + 1 overflow entry. */
export const MAX_DEFERRED_NAMED_SERVICES = MAX_METADATA_SERVICES - 1;

function hasPositiveUsage(delta: DeferredUsageDelta): boolean {
  return delta.requests > 0n
    || delta.inputTokens > 0n
    || delta.cachedInputTokens > 0n
    || delta.outputTokens > 0n
    || delta.outputImages > 0n
    || delta.videoGenerations > 0n
    || delta.videoSeconds > 0n
    || delta.inputCharacters > 0n;
}

function addUsageDeltas(target: DeferredUsageDelta, delta: DeferredUsageDelta): void {
  target.inputTokens += delta.inputTokens;
  target.cachedInputTokens += delta.cachedInputTokens;
  target.outputTokens += delta.outputTokens;
  target.requests += delta.requests;
  target.outputImages += delta.outputImages;
  target.videoGenerations += delta.videoGenerations;
  target.videoSeconds += delta.videoSeconds;
  target.inputCharacters += delta.inputCharacters;
}

function zeroUsageDelta(): DeferredUsageDelta {
  return {
    inputTokens: 0n,
    cachedInputTokens: 0n,
    outputTokens: 0n,
    requests: 0n,
    outputImages: 0n,
    videoGenerations: 0n,
    videoSeconds: 0n,
    inputCharacters: 0n,
  };
}

/**
 * Merge entries sharing the same service bucket and bound distinct named
 * services to `MAX_DEFERRED_NAMED_SERVICES` (folding any further named
 * services into a single `{ service: null, overflow: true }` entry while
 * keeping unattributed `{ service: null }` separate).
 */
export function compactDeferredPendingUsage(queue: DeferredPendingUsageQueue): void {
  const named = new Map<string, DeferredServiceUsageEntry>();
  let overflow: DeferredServiceUsageEntry | null = null;
  let unattributed: DeferredServiceUsageEntry | null = null;

  for (const entry of queue) {
    if (!hasPositiveUsage(entry)) continue;
    if (entry.service === null) {
      if (entry.overflow) {
        if (!overflow) overflow = { service: null, overflow: true, ...zeroUsageDelta() };
        addUsageDeltas(overflow, entry);
      } else {
        if (!unattributed) unattributed = { service: null, ...zeroUsageDelta() };
        addUsageDeltas(unattributed, entry);
      }
      continue;
    }
    const existing = named.get(entry.service);
    if (existing) {
      addUsageDeltas(existing, entry);
    } else if (named.size < MAX_DEFERRED_NAMED_SERVICES) {
      named.set(entry.service, {
        service: entry.service,
        inputTokens: entry.inputTokens,
        cachedInputTokens: entry.cachedInputTokens,
        outputTokens: entry.outputTokens,
        requests: entry.requests,
        outputImages: entry.outputImages,
        videoGenerations: entry.videoGenerations,
        videoSeconds: entry.videoSeconds,
        inputCharacters: entry.inputCharacters,
      });
    } else {
      if (!overflow) overflow = { service: null, overflow: true, ...zeroUsageDelta() };
      addUsageDeltas(overflow, entry);
    }
  }

  const compacted: DeferredPendingUsageQueue = [...named.values()];
  if (overflow) compacted.push(overflow);
  if (unattributed) compacted.push(unattributed);
  queue.splice(0, queue.length, ...compacted);
}

/**
 * Merge adjacent same-service entries (preserving strict FIFO order — never
 * merging non-adjacent entries for the same service) and bound length to
 * `MAX_METADATA_SERVICES`: keep a FIFO prefix of up to
 * `MAX_DEFERRED_NAMED_SERVICES` entries and fold any excess tail past that
 * prefix into one trailing `service: null` overflow entry.
 */
export function compactDeferredServiceAttribution(queue: DeferredServiceAttributionQueue): void {
  const merged: DeferredServiceAttributionQueue = [];
  for (const entry of queue) {
    if (entry.amount <= 0n) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.service === entry.service) {
      prev.amount += entry.amount;
    } else {
      merged.push({ service: entry.service, amount: entry.amount });
    }
  }
  if (merged.length > MAX_DEFERRED_NAMED_SERVICES) {
    let overflowAmount = 0n;
    for (let i = MAX_DEFERRED_NAMED_SERVICES; i < merged.length; i += 1) {
      overflowAmount += merged[i]!.amount;
    }
    merged.length = MAX_DEFERRED_NAMED_SERVICES;
    if (overflowAmount > 0n) {
      const last = merged[merged.length - 1];
      if (last && last.service === null) {
        last.amount += overflowAmount;
      } else {
        merged.push({ service: null, amount: overflowAmount });
      }
    }
  }
  queue.splice(0, queue.length, ...merged);
}

function parseNonNegativeBigIntString(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

/**
 * StoredChannel.deferredServiceAttribution for `state`, stored alongside the
 * authorization signing `cumulative`, its `verifiedCost` checkpoint, any
 * cumulative stripped pure price-mismatch excess (`priceMismatchExcess`), and
 * any bounded pending usage deltas (`pendingUsage`) for responses counted
 * without advancing signed metadata. Persists a checkpoint even when `queue`
 * is empty whenever `pendingUsage` is non-empty, `verifiedCost > cumulative`,
 * or `priceMismatchExcess > 0n`. Null when there is nothing to retain. Never
 * included in signed SpendingAuthMetadata.
 */
export function encodeDeferredServiceAttribution(
  state: DeferredAttributionState,
  cumulative: bigint,
): string | null {
  const { queue, verifiedCost, priceMismatchExcess } = state;
  const pendingUsage: DeferredPendingUsageQueue = (state.pendingUsage ?? []).map((entry) => ({ ...entry }));
  if (pendingUsage.length > 0) compactDeferredPendingUsage(pendingUsage);
  const hasVerifiedCheckpoint = verifiedCost > cumulative;
  const hasPriceMismatchExcess = priceMismatchExcess > 0n;
  const hasPendingUsage = pendingUsage.length > 0;
  if (queue.length === 0 && !hasPendingUsage && !hasVerifiedCheckpoint && !hasPriceMismatchExcess) return null;
  return JSON.stringify({
    cumulative: cumulative.toString(),
    verifiedCost: verifiedCost.toString(),
    ...(hasPriceMismatchExcess ? { priceMismatchExcess: priceMismatchExcess.toString() } : {}),
    entries: queue.map(({ service, amount }) => [service, amount.toString()]),
    ...(hasPendingUsage
      ? {
          pendingUsage: pendingUsage.map((entry) => ({
            service: entry.service,
            ...(entry.service === null && entry.overflow ? { overflow: true } : {}),
            requests: entry.requests.toString(),
            inputTokens: entry.inputTokens.toString(),
            cachedInputTokens: entry.cachedInputTokens.toString(),
            outputTokens: entry.outputTokens.toString(),
            outputImages: entry.outputImages.toString(),
            videoGenerations: entry.videoGenerations.toString(),
            videoSeconds: entry.videoSeconds.toString(),
            inputCharacters: entry.inputCharacters.toString(),
          })),
        }
      : {}),
  });
}

/** Decode local-only deferred service attribution, pending usage deltas, and checkpoints persisted on a channel row; null when absent or invalid. */
export function decodeDeferredServiceAttribution(
  stored: string | null | undefined,
): DecodedDeferredServiceAttribution | null {
  if (!stored) return null;
  try {
    const parsed = JSON.parse(stored) as {
      cumulative: unknown;
      verifiedCost?: unknown;
      priceMismatchExcess?: unknown;
      entries: unknown;
      pendingUsage?: unknown;
    };
    if (typeof parsed.cumulative !== 'string' || !Array.isArray(parsed.entries)) return null;
    const cumulative = BigInt(parsed.cumulative);
    if (cumulative < 0n) return null;
    let verifiedCost: bigint | undefined;
    if (parsed.verifiedCost !== undefined) {
      if (typeof parsed.verifiedCost !== 'string') return null;
      const parsedVerified = BigInt(parsed.verifiedCost);
      if (parsedVerified < 0n) return null;
      verifiedCost = parsedVerified;
    }
    let priceMismatchExcess: bigint | undefined;
    if (parsed.priceMismatchExcess !== undefined) {
      if (typeof parsed.priceMismatchExcess !== 'string') return null;
      const parsedExcess = BigInt(parsed.priceMismatchExcess);
      if (parsedExcess < 0n) return null;
      priceMismatchExcess = parsedExcess;
    }
    const entries: DeferredServiceAttributionQueue = [];
    for (const item of parsed.entries) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [service, rawAmount] = item;
      let normalizedService: string | null;
      if (service === null) {
        normalizedService = null;
      } else if (typeof service === 'string' && service.trim().length > 0) {
        normalizedService = service.trim();
      } else {
        continue;
      }
      if (typeof rawAmount !== 'string') continue;
      const amount = BigInt(rawAmount);
      if (amount > 0n) entries.push({ service: normalizedService, amount });
    }
    const pendingUsage: DeferredPendingUsageQueue = [];
    if (parsed.pendingUsage !== undefined) {
      if (!Array.isArray(parsed.pendingUsage)) return null;
      for (const raw of parsed.pendingUsage) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const item = raw as Record<string, unknown>;
        let normalizedService: string | null;
        if (item.service === null) {
          normalizedService = null;
        } else if (typeof item.service === 'string' && item.service.trim().length > 0) {
          normalizedService = item.service.trim();
        } else {
          continue;
        }
        const requests = parseNonNegativeBigIntString(item.requests);
        const inputTokens = parseNonNegativeBigIntString(item.inputTokens);
        const cachedInputTokens = parseNonNegativeBigIntString(item.cachedInputTokens);
        const outputTokens = parseNonNegativeBigIntString(item.outputTokens);
        const outputImages = parseNonNegativeBigIntString(item.outputImages);
        const videoGenerations = parseNonNegativeBigIntString(item.videoGenerations);
        const videoSeconds = parseNonNegativeBigIntString(item.videoSeconds);
        const inputCharacters = parseNonNegativeBigIntString(item.inputCharacters);
        if (
          requests === null || inputTokens === null || cachedInputTokens === null || outputTokens === null
          || outputImages === null || videoGenerations === null || videoSeconds === null || inputCharacters === null
        ) {
          continue;
        }
        const entry: DeferredServiceUsageEntry = {
          service: normalizedService,
          ...(normalizedService === null && item.overflow === true ? { overflow: true } : {}),
          requests,
          inputTokens,
          cachedInputTokens,
          outputTokens,
          outputImages,
          videoGenerations,
          videoSeconds,
          inputCharacters,
        };
        if (hasPositiveUsage(entry)) pendingUsage.push(entry);
      }
    }
    if (pendingUsage.length > 0) compactDeferredPendingUsage(pendingUsage);
    const hasVerifiedCheckpoint = verifiedCost !== undefined && verifiedCost > cumulative;
    const hasPriceMismatchExcess = priceMismatchExcess !== undefined && priceMismatchExcess > 0n;
    if (entries.length === 0 && pendingUsage.length === 0 && !hasVerifiedCheckpoint && !hasPriceMismatchExcess) return null;
    if (entries.length > 0) compactDeferredServiceAttribution(entries);
    return {
      entries,
      pendingUsage,
      cumulative,
      ...(verifiedCost !== undefined ? { verifiedCost } : {}),
      ...(hasPriceMismatchExcess ? { priceMismatchExcess } : {}),
    };
  } catch {
    return null;
  }
}
