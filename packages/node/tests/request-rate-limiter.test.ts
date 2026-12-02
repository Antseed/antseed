import { describe, expect, it } from 'vitest';
import { MAX_TRACKED_KEYS, RequestRateLimiter } from '../src/p2p/request-rate-limiter.js';

describe('RequestRateLimiter', () => {
  it('allows up to the limit per key per window, then refuses until the window ends', () => {
    let now = 1_200_000; // a window boundary
    const limiter = new RequestRateLimiter(3, () => now);
    expect([1, 2, 3].map(() => limiter.allow('a'))).toEqual([true, true, true]);
    expect(limiter.allow('a')).toBe(false);
    expect(limiter.allow('b')).toBe(true);
    expect(limiter.retryAfterSeconds()).toBe(60);

    now += 30_000;
    expect(limiter.allow('a')).toBe(false);
    expect(limiter.retryAfterSeconds()).toBe(30);

    now += 30_000;
    expect(limiter.allow('a')).toBe(true);
  });

  it('is off when the limit is 0', () => {
    const limiter = new RequestRateLimiter(0);
    expect(Array.from({ length: 100 }, () => limiter.allow('a')).every(Boolean)).toBe(true);
  });

  it('lets new keys through untracked once the table is full, and keeps limiting tracked ones', () => {
    const now = 1_200_000;
    const limiter = new RequestRateLimiter(1, () => now);
    for (let i = 0; i < MAX_TRACKED_KEYS; i++) expect(limiter.allow(`k${i}`)).toBe(true);
    expect(limiter.allow('k0')).toBe(false);
    expect(limiter.allow('new')).toBe(true);
    expect(limiter.allow('new')).toBe(true);
  });
});
