import { describe, expect, it } from 'vitest';
import { MAX_TRACKED_KEYS, RequestRateLimiter } from '../src/p2p/request-rate-limiter.js';

describe('RequestRateLimiter', () => {
  it('allows up to the limit per key per window, then refuses until the window ends', () => {
    let now = 1_200_000; // a window boundary
    const limiter = new RequestRateLimiter(3, () => now);
    expect([1, 2, 3].map(() => limiter.hit('a'))).toEqual([null, null, null]);
    expect(limiter.hit('a')).toBe(60);
    expect(limiter.hit('b')).toBeNull();

    now += 30_000;
    expect(limiter.hit('a')).toBe(30);

    now += 30_000;
    expect(limiter.hit('a')).toBeNull();
  });

  it('is off when the limit is 0', () => {
    const limiter = new RequestRateLimiter(0);
    expect(Array.from({ length: 100 }, () => limiter.hit('a')).every((r) => r === null)).toBe(true);
  });

  it('uses a monotonic clock by default', () => {
    const limiter = new RequestRateLimiter(1);
    const realDateNow = Date.now;
    try {
      expect(limiter.hit('a')).toBeNull();
      Date.now = () => realDateNow() - 5 * 60_000; // wall clock steps back five minutes
      const retryAfter = limiter.hit('a');
      expect(retryAfter).not.toBeNull();
      expect(retryAfter!).toBeLessThanOrEqual(60);
    } finally {
      Date.now = realDateNow;
    }
  });

  it('lets new keys through untracked once the table is full, and keeps limiting tracked ones', () => {
    const now = 1_200_000;
    const limiter = new RequestRateLimiter(1, () => now);
    for (let i = 0; i < MAX_TRACKED_KEYS; i++) expect(limiter.hit(`k${i}`)).toBeNull();
    expect(limiter.hit('k0')).not.toBeNull();
    expect(limiter.hit('new')).toBeNull();
    expect(limiter.hit('new')).toBeNull();
  });
});
