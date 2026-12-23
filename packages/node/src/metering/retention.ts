import type { MeteringStorage } from './storage.js';
import { debugLog } from '../utils/debug.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The first pass waits until the seller has finished starting. */
export const METERING_RETENTION_STARTUP_DELAY_MS = 60_000;

export interface MeteringRetentionOptions {
  metering: Pick<MeteringStorage, 'pruneFinishedSessions'>;
  /** Keep metering records this many days. */
  retentionDays: number;
  /** Buyers with a payment channel not known to have ended: their records are kept. */
  openChannelBuyers: () => Iterable<string>;
  /** Sessions this process is serving: their records are kept. */
  liveSessionIds: () => Iterable<string>;
  /** Since when the payment channel store knows of channels: a session from before is kept. */
  channelHistoryStart: () => number;
  /** Called after a pass that left old records behind, with why. Must not throw. */
  onWarning: (message: string) => void;
}

/**
 * Deletes a seller's finished sessions, with their records, once they are older
 * than the retention period. Runs once shortly after start and then once a day
 * on an unref'd timer; `stop()` cancels the timer, aborts a pass in progress and
 * waits for it, so the stores can be closed safely afterwards.
 */
export class MeteringRetention {
  private readonly _abort = new AbortController();
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _run: Promise<void> | null = null;
  private _stopped = false;

  constructor(private readonly _options: MeteringRetentionOptions) {}

  start(): void {
    if (this._stopped || this._timer || this._run) return;
    this._schedule(METERING_RETENTION_STARTUP_DELAY_MS);
  }

  /** One pass. A failure is reported as a warning; the next pass tries again. */
  async runOnce(): Promise<void> {
    const options = this._options;
    const signal = this._abort.signal;
    let warning: string | null = null;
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
        warning = 'kept old sessions from before the local payment channel store, since their channels may still be open';
      }
    } catch (err) {
      warning = `could not delete old records, trying again in a day: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (warning !== null && !signal.aborted) options.onWarning(warning);
  }

  async stop(): Promise<void> {
    this._stopped = true;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._abort.abort();
    await this._run;
  }

  private _schedule(delayMs: number): void {
    this._timer = setTimeout(() => {
      this._timer = null;
      this._run = this.runOnce().finally(() => {
        this._run = null;
        if (!this._stopped) this._schedule(DAY_MS);
      });
    }, delayMs);
    this._timer.unref?.();
  }
}
