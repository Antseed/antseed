const WINDOW_MS = 60_000;

/** Keys tracked in one window at most; past it new keys are let through untracked. */
export const MAX_TRACKED_KEYS = 10_000;

/**
 * Counts requests per key (a remote address) in fixed one-minute windows
 * shared by all keys. `hit` returns null while a key is within the current
 * window's quota, or the seconds until the window ends once it has used it up.
 * The counts are dropped as a whole when a window ends, so each call does
 * constant work and the table never exceeds MAX_TRACKED_KEYS.
 *
 * Windows run on a monotonic clock, so a wall-clock step cannot stretch one.
 */
export class RequestRateLimiter {
  private _counts = new Map<string, number>();
  private _windowStart = -Infinity;

  constructor(
    private readonly _perMinute: number,
    private readonly _now: () => number = () => performance.now(),
  ) {}

  /** Records a request for `key`; returns null if allowed, else seconds to wait (at least 1). */
  hit(key: string): number | null {
    if (!(this._perMinute > 0) || !Number.isFinite(this._perMinute)) return null;
    const now = this._now();
    if (now - this._windowStart >= WINDOW_MS) {
      this._windowStart = now - (now % WINDOW_MS);
      this._counts = new Map();
    }
    const previousCount = this._counts.get(key);
    if (previousCount === undefined && this._counts.size >= MAX_TRACKED_KEYS) return null;
    const count = (previousCount ?? 0) + 1;
    this._counts.set(key, count);
    if (count <= this._perMinute) return null;
    return Math.max(1, Math.ceil((this._windowStart + WINDOW_MS - now) / 1000));
  }
}
