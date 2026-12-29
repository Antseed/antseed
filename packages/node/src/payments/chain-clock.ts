/**
 * Tracks the latest observed chain block timestamp (Unix seconds) for dating
 * inference receipts. Returning the exact observed chain timestamp rather than
 * projecting ahead with local wall time guarantees `servedAt <= settledAt` and
 * avoids NTP-skew rejections in `AntseedWorkers.inferenceSigned` /
 * `inferenceSettled`. Once an observation ages past `maxStalenessMs` or stops
 * advancing past `maxNoProgressMs`, `nowSecs` fails open to local wall seconds
 * so idle gaps, RPC outages, or a frozen RPC head never produce receipts
 * outside buyer clock tolerance.
 */
export interface ChainClockOptions {
  /** Minimum interval between automatic background refreshes (ms). Default: 10s. */
  minRefreshIntervalMs?: number;
  /** Maximum wait for a single block-timestamp RPC call (ms). Default: 2.5s. */
  timeoutMs?: number;
  /** Max age of an observed chain timestamp before falling back to local wall time (ms). Default: 60s. */
  maxStalenessMs?: number;
  /** Max time a chain timestamp may stop advancing before falling back to local wall time (ms). Default: 120s. */
  maxNoProgressMs?: number;
  /** Clock source for throttling, staleness checks, and offline fallback (ms). Default: Date.now. */
  nowMs?: () => number;
}

const DEFAULT_MIN_REFRESH_INTERVAL_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 2_500;
/** Well below buyer RECEIPT_CLOCK_TOLERANCE_SECS (600s) and tight enough to avoid stale worker-registration boundaries. */
const DEFAULT_MAX_STALENESS_MS = 60_000;
/** Well below buyer RECEIPT_CLOCK_TOLERANCE_SECS (600s) while allowing brief idle/local-chain pauses. */
const DEFAULT_MAX_NO_PROGRESS_MS = 120_000;
const MAX_UINT48 = 0xffff_ffff_ffff;

function positiveMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function isValidChainTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_UINT48;
}

export class ChainClock {
  private readonly _minRefreshIntervalMs: number;
  private readonly _timeoutMs: number;
  private readonly _maxStalenessMs: number;
  private readonly _maxNoProgressMs: number;
  private readonly _nowMs: () => number;
  private _lastChainSecs: number | null = null;
  private _lastObservedMs: number | null = null;
  private _lastAdvancedMs: number | null = null;
  private _lastAttemptMs: number | null = null;
  private _inFlight: Promise<number | null> | null = null;

  constructor(
    private readonly _readBlockTimestamp: () => Promise<number>,
    options: ChainClockOptions = {},
  ) {
    this._minRefreshIntervalMs = positiveMs(options.minRefreshIntervalMs, DEFAULT_MIN_REFRESH_INTERVAL_MS);
    this._timeoutMs = positiveMs(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this._maxStalenessMs = positiveMs(options.maxStalenessMs, DEFAULT_MAX_STALENESS_MS);
    this._maxNoProgressMs = positiveMs(options.maxNoProgressMs, DEFAULT_MAX_NO_PROGRESS_MS);
    this._nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Latest observed chain block timestamp in Unix seconds, or null if none observed yet. */
  get lastChainSecs(): number | null {
    return this._lastChainSecs;
  }

  /** Record a chain block timestamp (monotonic: ignores lagging follower timestamps and non-uint48 values). */
  observe(chainTimestampSecs: number): void {
    if (!isValidChainTimestamp(chainTimestampSecs)) return;
    const now = this._nowMs();
    if (this._lastChainSecs === null || chainTimestampSecs > this._lastChainSecs) {
      this._lastChainSecs = chainTimestampSecs;
      this._lastObservedMs = now;
      this._lastAdvancedMs = now;
      return;
    }
    if (chainTimestampSecs === this._lastChainSecs) {
      this._lastObservedMs = now;
    }
  }

  private _isRefreshDue(now: number): boolean {
    return this._lastAttemptMs === null
      || now < this._lastAttemptMs
      || now - this._lastAttemptMs >= this._minRefreshIntervalMs;
  }

  /**
   * Synchronous receipt timestamp in Unix seconds.
   * Uses the latest observed chain block timestamp while fresh and advancing
   * (triggering a throttled background refresh once past `minRefreshIntervalMs`,
   * including when unobserved after a startup outage), failing open to local
   * wall time when unobserved, older than `maxStalenessMs`, or stalled longer
   * than `maxNoProgressMs`.
   */
  nowSecs(): number {
    const now = this._nowMs();
    if (this._isRefreshDue(now)) {
      void this.refresh(false);
    }
    if (
      this._lastChainSecs !== null
      && this._lastObservedMs !== null
      && this._lastAdvancedMs !== null
      && Math.abs(now - this._lastObservedMs) <= this._maxStalenessMs
      && Math.abs(now - this._lastAdvancedMs) <= this._maxNoProgressMs
    ) {
      return this._lastChainSecs;
    }
    return Math.floor(now / 1000);
  }

  /** Refresh from RPC (throttled unless `force` is true). Never throws. */
  async refresh(force = false): Promise<number | null> {
    if (this._inFlight) return this._inFlight;
    const now = this._nowMs();
    if (!force && !this._isRefreshDue(now)) {
      return this._lastChainSecs;
    }
    this._lastAttemptMs = now;
    const run = this._fetchBounded();
    this._inFlight = run;
    try {
      return await run;
    } finally {
      if (this._inFlight === run) this._inFlight = null;
    }
  }

  private async _fetchBounded(): Promise<number | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this._timeoutMs);
        if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
          timer.unref();
        }
      });
      const ts = await Promise.race([
        this._readBlockTimestamp().then((v) => (isValidChainTimestamp(v) ? v : null)).catch(() => null),
        timeout,
      ]);
      if (ts !== null) this.observe(ts);
      return this._lastChainSecs;
    } catch {
      return this._lastChainSecs;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
