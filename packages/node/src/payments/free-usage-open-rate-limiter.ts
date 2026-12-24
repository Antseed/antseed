import { normalizeRemoteIp } from './seller-free-tier-limiter.js';

export interface FreeUsageOpenRateLimitConfig {
  /** Sliding window in ms for on-chain open attempt rate limiting (default: 1 hour). */
  openRateWindowMs?: number;
  /** Max on-chain open attempts per buyer address per window (default: 5; 0 = unlimited). */
  maxOpensPerBuyerPerWindow?: number;
  /** Max on-chain open attempts per remote IP / IPv6 /64 per window (default: 10; 0 = unlimited). */
  maxOpensPerIpPerWindow?: number;
  /** Max on-chain open attempts across all buyers per window (default: 60; 0 = unlimited). */
  maxGlobalOpensPerWindow?: number;
  /** Optional clock (defaults to `Date.now`). */
  now?: () => number;
}

const DEFAULT_OPEN_RATE_WINDOW_MS = 60 * 60_000;
const DEFAULT_MAX_OPENS_PER_BUYER = 5;
const DEFAULT_MAX_OPENS_PER_IP = 10;
const DEFAULT_MAX_GLOBAL_OPENS = 60;

function pruneTimestamps(timestamps: number[], cutoff: number): number[] {
  let i = 0;
  while (i < timestamps.length && timestamps[i]! <= cutoff) i++;
  return i === 0 ? timestamps : timestamps.slice(i);
}

/**
 * Sliding-window attempt limiter for seller-funded `AntseedFreeUsage.open()`
 * calls. Checks global, per-buyer, and per-IP (IPv4 / IPv6 `/64`) budgets
 * before charging any scope, and periodically evicts expired buckets.
 */
export class FreeUsageOpenRateLimiter {
  private readonly _windowMs: number;
  private readonly _maxPerBuyer: number;
  private readonly _maxPerIp: number;
  private readonly _maxGlobal: number;
  private readonly _now: () => number;
  private readonly _hits = new Map<string, number[]>();
  private _lastSweepAt = 0;

  constructor(config: FreeUsageOpenRateLimitConfig = {}) {
    this._windowMs = Math.max(1, Math.trunc(config.openRateWindowMs ?? DEFAULT_OPEN_RATE_WINDOW_MS));
    this._maxPerBuyer = Math.max(0, Math.trunc(config.maxOpensPerBuyerPerWindow ?? DEFAULT_MAX_OPENS_PER_BUYER));
    this._maxPerIp = Math.max(0, Math.trunc(config.maxOpensPerIpPerWindow ?? DEFAULT_MAX_OPENS_PER_IP));
    this._maxGlobal = Math.max(0, Math.trunc(config.maxGlobalOpensPerWindow ?? DEFAULT_MAX_GLOBAL_OPENS));
    this._now = config.now ?? Date.now;
  }

  /** Number of currently retained rate-limit buckets (global, buyer, and IP). */
  get trackedBucketCount(): number {
    return this._hits.size;
  }

  /**
   * Check all applicable scopes and record one admitted open attempt.
   * Throws `free_usage_open_rate_limited` without charging any bucket if any
   * scope is already at its limit.
   */
  consume(buyerEvmAddr: string, remoteIp: string | null): void {
    const now = this._now();
    const cutoff = now - this._windowMs;
    if (this._lastSweepAt === 0) {
      this._lastSweepAt = now;
    } else if (now - this._lastSweepAt >= this._windowMs) {
      this._evictExpiredBuckets(cutoff);
      this._lastSweepAt = now;
    }

    const buyerKey = buyerEvmAddr.toLowerCase();
    const ipKey = normalizeRemoteIp(remoteIp);
    const scopes = [
      { scope: 'global', key: 'global', limit: this._maxGlobal },
      { scope: 'buyer', key: `buyer:${buyerKey}`, limit: this._maxPerBuyer },
      { scope: 'ip', key: ipKey ? `ip:${ipKey}` : null, limit: this._maxPerIp },
    ];
    const pending: [string, number[]][] = [];
    for (const { scope, key, limit } of scopes) {
      if (key === null || !(limit > 0)) continue;
      const hits = pruneTimestamps(this._hits.get(key) ?? [], cutoff);
      const full = hits.length >= limit;
      if (hits.length === 0) {
        this._hits.delete(key);
      } else if (scope === 'global' || full) {
        this._hits.set(key, hits);
      }
      if (full) {
        throw new Error(`free_usage_open_rate_limited: scope=${scope} limit=${limit}`);
      }
      pending.push([key, hits]);
    }
    for (const [key, hits] of pending) {
      hits.push(now);
      this._hits.set(key, hits);
    }
  }

  private _evictExpiredBuckets(cutoff: number): void {
    for (const [key, hits] of this._hits) {
      if (hits.length === 0 || hits[hits.length - 1]! <= cutoff) {
        this._hits.delete(key);
      }
    }
  }
}
