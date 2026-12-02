const WINDOW_MS = 60_000;

/** Keys tracked in one window at most; past it new keys are let through untracked. */
export const MAX_TRACKED_KEYS = 10_000;

/**
 * Counts requests per key (a remote address) in fixed one-minute windows
 * shared by all keys. `allow` returns false once a key has used up the
 * current window. The counts are dropped as a whole when a window ends, so
 * each call does constant work and the table never exceeds MAX_TRACKED_KEYS.
 */
export class RequestRateLimiter {
  private _counts = new Map<string, number>();
  private _windowStart = -Infinity;

  constructor(
    private readonly _perMinute: number,
    private readonly _now: () => number = Date.now,
  ) {}

  allow(key: string): boolean {
    if (!(this._perMinute > 0) || !Number.isFinite(this._perMinute)) return true;
    const now = this._now();
    if (now - this._windowStart >= WINDOW_MS) {
      this._windowStart = now - (now % WINDOW_MS);
      this._counts = new Map();
    }
    const count = (this._counts.get(key) ?? 0) + 1;
    if (count === 1 && this._counts.size >= MAX_TRACKED_KEYS) return true;
    this._counts.set(key, count);
    return count <= this._perMinute;
  }

  /** Seconds until the current window ends (at least 1). */
  retryAfterSeconds(): number {
    return Math.max(1, Math.ceil((this._windowStart + WINDOW_MS - this._now()) / 1000));
  }
}
