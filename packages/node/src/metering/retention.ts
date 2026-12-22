import type { MeteringStorage } from './storage.js';
import { debugLog, debugWarn } from '../utils/debug.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface MeteringRetentionOptions {
  metering: Pick<MeteringStorage, 'pruneFinishedOlderThan'>;
  /** Keep metering records this many days. */
  retentionDays: number;
  /** Buyers with a payment channel not known to have ended: their records are kept. */
  openChannelBuyers: () => Iterable<string>;
  /** Sessions this process is serving: their records are kept. */
  liveSessionIds: () => Iterable<string>;
  /** How often to prune after the first run. Default: once a day. */
  intervalMs?: number;
  now?: () => number;
}

/** Delete a seller's finished metering records older than the retention period. */
function pruneMeteringRecords(options: MeteringRetentionOptions): void {
  const now = options.now ?? Date.now;
  const cutoff = now() - options.retentionDays * DAY_MS;
  try {
    const result = options.metering.pruneFinishedOlderThan(cutoff, options.openChannelBuyers(), options.liveSessionIds());
    debugLog(
      `[Metering] Retention ${options.retentionDays}d: deleted ${result.eventsDeleted} event(s), `
      + `${result.receiptsDeleted} receipt(s), ${result.verificationsDeleted} verification(s), `
      + `${result.sessionsDeleted} session(s)`,
    );
  } catch (err) {
    debugWarn(`[Metering] Retention pruning failed: ${err instanceof Error ? err.message : err}`);
  }
}

/** Prune now and then every `intervalMs` until the returned stop function is called. */
export function startMeteringRetention(options: MeteringRetentionOptions): () => void {
  pruneMeteringRecords(options);
  const timer = setInterval(() => pruneMeteringRecords(options), options.intervalMs ?? DAY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
