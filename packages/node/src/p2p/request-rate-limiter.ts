/**
 * Counts requests per key (a remote address) in fixed one-minute windows.
 * `allow` returns false once a key has used up its window.
 */
export class RequestRateLimiter {
  private readonly _windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly _perMinute: number,
    private readonly _now: () => number = Date.now,
  ) {}

  allow(key: string): boolean {
    if (!(this._perMinute > 0) || !Number.isFinite(this._perMinute)) return true;
    const now = this._now();
    const window = this._windows.get(key);
    if (!window || now - window.start >= 60_000) {
      if (this._windows.size >= 10_000) this._prune(now);
      this._windows.set(key, { start: now, count: 1 });
      return true;
    }
    window.count += 1;
    return window.count <= this._perMinute;
  }

  /** Seconds until `key`'s window resets (at least 1). */
  retryAfterSeconds(key: string): number {
    const window = this._windows.get(key);
    if (!window) return 1;
    return Math.max(1, Math.ceil((window.start + 60_000 - this._now()) / 1000));
  }

  private _prune(now: number): void {
    for (const [key, window] of this._windows) {
      if (now - window.start >= 60_000) this._windows.delete(key);
    }
  }
}
