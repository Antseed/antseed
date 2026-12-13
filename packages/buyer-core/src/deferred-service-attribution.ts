import { MAX_METADATA_SERVICES } from '@antseed/protocol/signatures';

/**
 * Per-service spend clipped when a response was counted above the signed
 * cumulative, FIFO. `service: null` is the dedicated overflow bucket for
 * clipped entries past `MAX_DEFERRED_NAMED_SERVICES`, draining directly into
 * `OTHER_SERVICES_METADATA_ID` rather than any real named service.
 */
export type DeferredServiceAttributionEntry = { service: string | null; amount: bigint };
export type DeferredServiceAttributionQueue = DeferredServiceAttributionEntry[];

export type DeferredAttributionState = {
  queue: readonly DeferredServiceAttributionEntry[];
  verifiedCost: bigint;
  priceMismatchExcess: bigint;
};

export interface DecodedDeferredServiceAttribution {
  entries: DeferredServiceAttributionQueue;
  cumulative: bigint;
  verifiedCost?: bigint;
  priceMismatchExcess?: bigint;
}

/** Matches `boundServiceMetadata` / `withServiceMetadata`: 31 FIFO prefix entries + 1 overflow entry. */
export const MAX_DEFERRED_NAMED_SERVICES = MAX_METADATA_SERVICES - 1;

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

/**
 * StoredChannel.deferredServiceAttribution for `state`, stored alongside the
 * authorization signing `cumulative`, its `verifiedCost` checkpoint, and any
 * cumulative stripped pure price-mismatch excess (`priceMismatchExcess`).
 * Persists a checkpoint even when `queue` is empty (for example when
 * `disableMetadataV2Services` is set or no service name was tracked) whenever
 * `verifiedCost > cumulative` or `priceMismatchExcess > 0n`. Null when there
 * is nothing to retain. Never included in signed SpendingAuthMetadata.
 */
export function encodeDeferredServiceAttribution(
  state: DeferredAttributionState,
  cumulative: bigint,
): string | null {
  const { queue, verifiedCost, priceMismatchExcess } = state;
  const hasVerifiedCheckpoint = verifiedCost > cumulative;
  const hasPriceMismatchExcess = priceMismatchExcess > 0n;
  if (queue.length === 0 && !hasVerifiedCheckpoint && !hasPriceMismatchExcess) return null;
  return JSON.stringify({
    cumulative: cumulative.toString(),
    ...(hasVerifiedCheckpoint || queue.length > 0
      ? { verifiedCost: verifiedCost.toString() }
      : {}),
    ...(hasPriceMismatchExcess ? { priceMismatchExcess: priceMismatchExcess.toString() } : {}),
    entries: queue.map(({ service, amount }) => [service, amount.toString()]),
  });
}

/** Decode local-only deferred service attribution and checkpoints persisted on a channel row; null when absent or invalid. */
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
    const hasVerifiedCheckpoint = verifiedCost !== undefined && verifiedCost > cumulative;
    const hasPriceMismatchExcess = priceMismatchExcess !== undefined && priceMismatchExcess > 0n;
    if (entries.length === 0 && !hasVerifiedCheckpoint && !hasPriceMismatchExcess) return null;
    if (entries.length > 0) compactDeferredServiceAttribution(entries);
    return {
      entries,
      cumulative,
      ...(verifiedCost !== undefined ? { verifiedCost } : {}),
      ...(hasPriceMismatchExcess ? { priceMismatchExcess } : {}),
    };
  } catch {
    return null;
  }
}
