import { describe, expect, it } from 'vitest';
import { FreeUsageOpenRateLimiter } from '../src/payments/free-usage-open-rate-limiter.js';

describe('FreeUsageOpenRateLimiter', () => {
  it('groups IPv6 addresses in the same /64 into one IP bucket while isolating distinct /64 prefixes', () => {
    const limiter = new FreeUsageOpenRateLimiter({
      openRateWindowMs: 60_000,
      maxOpensPerBuyerPerWindow: 10,
      maxOpensPerIpPerWindow: 2,
      maxGlobalOpensPerWindow: 10,
    });

    limiter.consume('0x0000000000000000000000000000000000000001', '2001:db8:abcd:1::1');
    limiter.consume('0x0000000000000000000000000000000000000002', '2001:db8:abcd:1::ffff');
    // Third distinct buyer in the same IPv6 /64 is blocked by the shared per-IP limit.
    expect(() =>
      limiter.consume('0x0000000000000000000000000000000000000003', '2001:db8:abcd:1::42'),
    ).toThrow(/scope=ip/);

    // A buyer in a different IPv6 /64 gets its own IP bucket and is admitted.
    expect(() =>
      limiter.consume('0x0000000000000000000000000000000000000003', '2001:db8:abcd:2::1'),
    ).not.toThrow();
  });

  it('evicts expired buyer and IP rate-limit buckets across successive windows', () => {
    let nowMs = 1_000_000;
    const limiter = new FreeUsageOpenRateLimiter({
      openRateWindowMs: 10_000,
      maxOpensPerBuyerPerWindow: 1,
      maxOpensPerIpPerWindow: 2,
      maxGlobalOpensPerWindow: 10,
      now: () => nowMs,
    });

    limiter.consume('0x0000000000000000000000000000000000000011', '198.51.100.1');
    limiter.consume('0x0000000000000000000000000000000000000012', '198.51.100.2');
    // global + 2 buyers + 2 IPs = 5 retained buckets
    expect(limiter.trackedBucketCount).toBe(5);

    // Advance past the window and admit a fresh buyer/IP; previous expired buckets are swept.
    nowMs += 10_001;
    limiter.consume('0x0000000000000000000000000000000000000013', '198.51.100.3');
    // Only global + 1 active buyer + 1 active IP remain
    expect(limiter.trackedBucketCount).toBe(3);
  });
});
