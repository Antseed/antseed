import type { MeteringStorage } from './storage.js';
import { debugLog } from '../utils/debug.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Why metering records past the retention period are still there. */
export interface MeteringRetentionFailure {
  /** The store that could not be opened, or `prune` when a pass itself failed (the next daily pass tries again). */
  reason: 'metering-store' | 'channel-store' | 'prune';
  error: string;
}

interface MeteringRetentionOptions {
  metering: Pick<MeteringStorage, 'pruneFinishedOlderThan'>;
  /** Keep metering records this many days. */
  retentionDays: number;
  /** Buyers with a payment channel not known to have ended: their records are kept. */
  openChannelBuyers: () => Iterable<string>;
  /** Sessions this process is serving: their records are kept. */
  liveSessionIds: () => Iterable<string>;
  /** Called after every pass, with what went wrong or null when it succeeded. */
  onPass: (error: string | null) => void;
}

/** Delete a seller's finished metering records older than the retention period. */
function pruneMeteringRecords(options: MeteringRetentionOptions): void {
  const cutoff = Date.now() - options.retentionDays * DAY_MS;
  let error: string | null = null;
  try {
    const result = options.metering.pruneFinishedOlderThan(cutoff, options.openChannelBuyers(), options.liveSessionIds());
    debugLog(
      `[Metering] Retention ${options.retentionDays}d: deleted ${result.eventsDeleted} event(s), `
      + `${result.receiptsDeleted} receipt(s), ${result.verificationsDeleted} verification(s), `
      + `${result.sessionsDeleted} session(s)`,
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  options.onPass(error);
}

/** Prune now and then once a day until the returned stop function is called. */
export function startMeteringRetention(options: MeteringRetentionOptions): () => void {
  pruneMeteringRecords(options);
  const timer = setInterval(() => pruneMeteringRecords(options), DAY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
