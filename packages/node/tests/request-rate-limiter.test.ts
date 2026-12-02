import { describe, expect, it } from 'vitest';
import { RequestRateLimiter } from '../src/p2p/request-rate-limiter.js';

describe('RequestRateLimiter', () => {
  it('allows up to the limit per key per minute, then refuses until the window resets', () => {
    let now = 1_000_000;
    const limiter = new RequestRateLimiter(3, () => now);
    expect([1, 2, 3].map(() => limiter.allow('a'))).toEqual([true, true, true]);
    expect(limiter.allow('a')).toBe(false);
    expect(limiter.allow('b')).toBe(true);
    expect(limiter.retryAfterSeconds('a')).toBe(60);

    now += 30_000;
    expect(limiter.allow('a')).toBe(false);
    expect(limiter.retryAfterSeconds('a')).toBe(30);

    now += 30_000;
    expect(limiter.allow('a')).toBe(true);
  });

  it('is off when the limit is 0', () => {
    const limiter = new RequestRateLimiter(0);
    expect(Array.from({ length: 100 }, () => limiter.allow('a')).every(Boolean)).toBe(true);
  });
});
