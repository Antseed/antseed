import { describe, expect, it, vi } from 'vitest';
import { ChainClock } from '../src/payments/chain-clock.js';

describe('ChainClock', () => {
  it('falls back to local wall seconds before any chain timestamp is observed', () => {
    const clock = new ChainClock(async () => 1_700_000_000, {
      nowMs: () => 1_800_000_123_456,
    });
    expect(clock.lastChainSecs).toBeNull();
    expect(clock.nowSecs()).toBe(1_800_000_123);
  });

  it('returns the exact observed chain timestamp without projecting ahead of the chain', async () => {
    let wallMs = 1_800_000_000_000;
    const readBlockTimestamp = vi.fn().mockResolvedValue(1_700_000_010);
    const clock = new ChainClock(readBlockTimestamp, {
      minRefreshIntervalMs: 10_000,
      nowMs: () => wallMs,
    });

    await expect(clock.refresh(true)).resolves.toBe(1_700_000_010);
    expect(clock.nowSecs()).toBe(1_700_000_010);

    // Local wall time advances, but chain has not moved: still returns 1_700_000_010.
    wallMs += 5_000;
    expect(clock.nowSecs()).toBe(1_700_000_010);
    expect(readBlockTimestamp).toHaveBeenCalledTimes(1);
  });

  it('keeps observed timestamps monotonic against lagging fallback RPCs and invalid or out-of-range uint48 values', () => {
    const clock = new ChainClock(async () => 0);
    clock.observe(1_700_000_500);
    clock.observe(1_700_000_495); // lagging follower
    clock.observe(0);
    clock.observe(-10);
    clock.observe(Number.NaN);
    clock.observe(2 ** 48); // exceeds uint48 max
    expect(clock.lastChainSecs).toBe(1_700_000_500);

    clock.observe(1_700_000_502);
    expect(clock.lastChainSecs).toBe(1_700_000_502);

    clock.observe(2 ** 48 - 1); // max uint48 is accepted
    expect(clock.lastChainSecs).toBe(2 ** 48 - 1);
  });

  it('throttles automatic refreshes, deduplicates in-flight calls, and honors force', async () => {
    let wallMs = 1_000_000;
    let resolveFirst!: (ts: number) => void;
    const readBlockTimestamp = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(1_700_000_020);

    const clock = new ChainClock(readBlockTimestamp, {
      minRefreshIntervalMs: 10_000,
      nowMs: () => wallMs,
    });

    const p1 = clock.refresh(false);
    const p2 = clock.refresh(false);
    expect(readBlockTimestamp).toHaveBeenCalledTimes(1);
    resolveFirst(1_700_000_010);
    await expect(Promise.all([p1, p2])).resolves.toEqual([1_700_000_010, 1_700_000_010]);

    // Within throttle window: skipped unless forced.
    wallMs += 5_000;
    await expect(clock.refresh(false)).resolves.toBe(1_700_000_010);
    expect(readBlockTimestamp).toHaveBeenCalledTimes(1);

    // Forced refresh runs immediately.
    await expect(clock.refresh(true)).resolves.toBe(1_700_000_020);
    expect(readBlockTimestamp).toHaveBeenCalledTimes(2);
  });

  it('triggers a background refresh from nowSecs once the throttle window elapses', async () => {
    let wallMs = 1_000_000;
    const readBlockTimestamp = vi.fn()
      .mockResolvedValueOnce(1_700_000_100)
      .mockResolvedValueOnce(1_700_000_115);

    const clock = new ChainClock(readBlockTimestamp, {
      minRefreshIntervalMs: 10_000,
      nowMs: () => wallMs,
    });

    await clock.refresh(true);
    expect(clock.nowSecs()).toBe(1_700_000_100);

    wallMs += 10_000;
    // Synchronous return still returns current value while kicking off background refresh.
    expect(clock.nowSecs()).toBe(1_700_000_100);
    await vi.waitFor(() => expect(clock.lastChainSecs).toBe(1_700_000_115));
  });

  it('fails open on RPC errors and hung calls without leaking timers', async () => {
    vi.useFakeTimers();
    try {
      const failing = new ChainClock(async () => { throw new Error('rpc down'); });
      await expect(failing.refresh(true)).resolves.toBeNull();
      expect(failing.lastChainSecs).toBeNull();

      const hung = new ChainClock(() => new Promise<number>(() => {}), { timeoutMs: 2_500 });
      const p = hung.refresh(true);
      await vi.advanceTimersByTimeAsync(2_500);
      await expect(p).resolves.toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('expires stale chain observations past default 60s maxStalenessMs and recovers on fresh equal or newer reads', async () => {
    let wallMs = 1_800_000_000_000;
    const chainTs = 1_799_999_990;
    const readBlockTimestamp = vi.fn().mockImplementation(async () => chainTs);

    const clock = new ChainClock(readBlockTimestamp, {
      minRefreshIntervalMs: 10_000,
      nowMs: () => wallMs,
    });

    await clock.refresh(true);
    expect(clock.nowSecs()).toBe(1_799_999_990);

    // Advance wall clock beyond default 60s maxStalenessMs while RPC is unavailable: falls back to local wall seconds.
    readBlockTimestamp.mockRejectedValueOnce(new Error('rpc outage'));
    wallMs += 70_000;
    expect(clock.nowSecs()).toBe(Math.floor(wallMs / 1000));
    await vi.waitFor(() => expect(readBlockTimestamp).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 0));

    // When RPC recovers with the same block timestamp (e.g. idle Anvil), observation becomes fresh again.
    wallMs += 15_000;
    await clock.refresh(true);
    expect(readBlockTimestamp).toHaveBeenCalledTimes(3);
    expect(clock.nowSecs()).toBe(1_799_999_990);

    // Invalid non-positive options fall back to safe defaults without crashing.
    const safeClock = new ChainClock(async () => 1_700_000_000, {
      minRefreshIntervalMs: 0,
      timeoutMs: -5,
      maxStalenessMs: Number.NaN,
      nowMs: () => wallMs,
    });
    await expect(safeClock.refresh(true)).resolves.toBe(1_700_000_000);
  });

  it('self-heals unobserved clocks via throttled background refresh and handles backwards wall-clock steps', async () => {
    let wallMs = 1_800_000_000_000;
    const readBlockTimestamp = vi.fn()
      .mockRejectedValueOnce(new Error('startup rpc down'))
      .mockResolvedValueOnce(1_799_999_995)
      .mockResolvedValueOnce(1_800_000_005);

    const clock = new ChainClock(readBlockTimestamp, {
      minRefreshIntervalMs: 10_000,
      nowMs: () => wallMs,
    });

    // Startup refresh fails -> clock starts unobserved.
    expect(await clock.refresh(true)).toBeNull();
    expect(clock.lastChainSecs).toBeNull();

    // Within throttle window: nowSecs falls back to wall time and does not spam RPC.
    wallMs += 5_000;
    expect(clock.nowSecs()).toBe(Math.floor(wallMs / 1000));
    expect(readBlockTimestamp).toHaveBeenCalledTimes(1);

    // Once minRefreshIntervalMs elapses, nowSecs triggers background refresh even while unobserved.
    wallMs += 5_000;
    expect(clock.nowSecs()).toBe(Math.floor(wallMs / 1000));
    await vi.waitFor(() => expect(clock.lastChainSecs).toBe(1_799_999_995));
    expect(clock.nowSecs()).toBe(1_799_999_995);

    // Backwards NTP jump makes refresh due immediately instead of locking out throttling.
    wallMs -= 3_000;
    expect(clock.nowSecs()).toBe(1_799_999_995);
    await vi.waitFor(() => expect(clock.lastChainSecs).toBe(1_800_000_005));
    expect(readBlockTimestamp).toHaveBeenCalledTimes(3);
  });

  it('falls back to wall time when repeated RPC reads return a frozen block timestamp past maxNoProgressMs and recovers on strictly newer reads', async () => {
    let wallMs = 1_800_000_000_000;
    let chainTs = 1_799_999_995;
    const readBlockTimestamp = vi.fn().mockImplementation(async () => chainTs);

    const clock = new ChainClock(readBlockTimestamp, {
      minRefreshIntervalMs: 10_000,
      maxStalenessMs: 60_000,
      maxNoProgressMs: 120_000,
      nowMs: () => wallMs,
    });

    await clock.refresh(true);
    expect(clock.nowSecs()).toBe(1_799_999_995);

    // Repeated successful RPC reads with the exact same frozen block timestamp refresh
    // observation recency, but do not extend progress past maxNoProgressMs.
    for (let step = 1; step <= 4; step += 1) {
      wallMs += 30_000;
      await clock.refresh(true);
      expect(clock.nowSecs()).toBe(1_799_999_995);
    }
    expect(readBlockTimestamp).toHaveBeenCalledTimes(5);

    // One more refresh past the 120s no-progress limit: observation is still fresh (0ms old),
    // yet nowSecs() must fail open to local wall seconds because the head stopped advancing.
    wallMs += 1_000;
    await clock.refresh(true);
    expect(readBlockTimestamp).toHaveBeenCalledTimes(6);
    expect(clock.nowSecs()).toBe(Math.floor(wallMs / 1000));

    // Additional reads returning the same frozen timestamp still stay on wall time.
    wallMs += 20_000;
    await clock.refresh(true);
    expect(clock.nowSecs()).toBe(Math.floor(wallMs / 1000));

    // As soon as the RPC head advances to a strictly newer timestamp, ChainClock recovers.
    chainTs = 1_800_000_140;
    await clock.refresh(true);
    expect(clock.lastChainSecs).toBe(1_800_000_140);
    expect(clock.nowSecs()).toBe(1_800_000_140);
  });
});
