import type { MeteringStorage } from './storage.js';
import { debugLog } from '../utils/debug.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Why metering records past the retention period are still there. */
export interface MeteringRetentionFailure {
  /**
   * `metering-store`, `channel-store`: the store could not be opened, so retention is not running.
   * `channel-history`: paid sessions from before the channel store's history were kept.
   * `prune`: a pass failed; the next daily one tries again.
   */
  reason: 'metering-store' | 'channel-store' | 'channel-history' | 'prune';
  error: string;
}

/** How metering retention is doing: `pending` until the first pass ends, then as the last pass went. */
export type MeteringRetentionStatus =
  | { state: 'pending' | 'ok'; failure: null }
  | { state: 'failed'; failure: MeteringRetentionFailure };

interface MeteringRetentionOptions {
  metering: Pick<MeteringStorage, 'pruneFinishedSessions'>;
  /** Keep metering records this many days. */
  retentionDays: number;
  /** Buyers with a payment channel not known to have ended: their records are kept. */
  openChannelBuyers: () => Iterable<string>;
  /** Sessions this process is serving: their records are kept. */
  liveSessionIds: () => Iterable<string>;
  /** Since when the payment channel store knows of channels: a paid session from before is kept. */
  channelHistoryStart: () => number;
  /** Called when a pass ends, with why records were left or null when none were. */
  onPass: (failure: MeteringRetentionFailure | null) => void;
}

/** Delete a seller's finished sessions, with their records, older than the retention period. */
async function pruneMeteringRecords(options: MeteringRetentionOptions, signal: AbortSignal): Promise<void> {
  let failure: MeteringRetentionFailure | null = null;
  try {
    const result = await options.metering.pruneFinishedSessions({
      olderThanMs: Date.now() - options.retentionDays * DAY_MS,
      keepBuyerPeerIds: options.openChannelBuyers,
      liveSessionIds: options.liveSessionIds,
      channelHistoryStartMs: options.channelHistoryStart(),
      signal,
    });
    debugLog(
      `[Metering] Retention ${options.retentionDays}d: deleted ${result.sessionsDeleted} session(s), `
      + `${result.eventsDeleted} event(s), ${result.receiptsDeleted} receipt(s), ${result.verificationsDeleted} verification(s)`,
    );
    if (result.unknownChannelSessions) {
      failure = { reason: 'channel-history', error: 'paid sessions are older than the payment channel store, so their channels may still be open' };
    }
  } catch (err) {
    failure = { reason: 'prune', error: err instanceof Error ? err.message : String(err) };
  }
  if (!signal.aborted) options.onPass(failure);
}

/** Prune in the background now and then once a day, until the returned stop function is called. */
export function startMeteringRetention(options: MeteringRetentionOptions): () => void {
  const abort = new AbortController();
  void pruneMeteringRecords(options, abort.signal);
  const timer = setInterval(() => void pruneMeteringRecords(options, abort.signal), DAY_MS);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    abort.abort();
  };
}
