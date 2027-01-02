import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComputeWindowScheduler, isWithinWindows, parseComputeWindows } from './compute-windows.js';

describe('parseComputeWindows', () => {
  it('parses a day range and a time window', () => {
    expect(parseComputeWindows('mon-fri 09:00-18:00')).toEqual([{ startMinute: 9 * 60, endMinute: 18 * 60, days: [1, 2, 3, 4, 5] }]);
  });

  it('parses several windows separated by semicolons, a day list, and "daily"', () => {
    expect(parseComputeWindows('sat,sun 10:00-14:00;daily 00:00-01:00')).toEqual([
      { startMinute: 10 * 60, endMinute: 14 * 60, days: [6, 0] },
      { startMinute: 0, endMinute: 60 },
    ]);
  });

  it('wraps a day range across the week (fri-mon)', () => {
    expect(parseComputeWindows('fri-mon 08:00-09:00')[0]!.days).toEqual([5, 6, 0, 1]);
  });

  it('refuses a window that would span midnight', () => {
    expect(() => parseComputeWindows('daily 22:00-06:00')).toThrow(/may not cross midnight/);
  });

  it('accepts 24:00 as an end only', () => {
    expect(parseComputeWindows('daily 22:00-24:00')).toEqual([{ startMinute: 22 * 60, endMinute: 24 * 60 }]);
    expect(() => parseComputeWindows('daily 24:00-24:00')).toThrow(/Invalid time of day/);
  });

  it('refuses a malformed entry, time or day name', () => {
    expect(() => parseComputeWindows('mon-fri')).toThrow(/Invalid --compute-windows entry/);
    expect(() => parseComputeWindows('mon-fri 25:00-26:00')).toThrow(/Invalid time of day/);
    expect(() => parseComputeWindows('funday 09:00-10:00')).toThrow(/Invalid day/);
  });

  it('refuses a spec with no usable window', () => {
    for (const spec of ['', '  ', ' ; ; ']) expect(() => parseComputeWindows(spec)).toThrow(/at least one/);
    expect(() => parseComputeWindows(', 09:00-10:00')).toThrow(/Invalid day list/);
  });
});

describe('isWithinWindows', () => {
  const windows = parseComputeWindows('mon-fri 09:00-18:00');

  it('is true inside the window on a matching day', () => {
    expect(isWithinWindows(windows, new Date(2024, 0, 1, 12, 0))).toBe(true); // Monday
  });

  it('is false before the window opens, at the moment it closes, and on a day it does not cover', () => {
    expect(isWithinWindows(windows, new Date(2024, 0, 1, 8, 59))).toBe(false);
    expect(isWithinWindows(windows, new Date(2024, 0, 1, 18, 0))).toBe(false);
    expect(isWithinWindows(windows, new Date(2024, 0, 6, 12, 0))).toBe(false); // Saturday
  });
});

describe('ComputeWindowScheduler', () => {
  let now: Date;
  let paused: boolean[];
  let setPaused: (paused: boolean) => void;
  let drained: number;
  let scheduler: ComputeWindowScheduler | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    paused = [];
    setPaused = (p) => paused.push(p);
    drained = 0;
  });

  afterEach(() => {
    scheduler?.stop();
    scheduler = undefined;
    vi.useRealTimers();
  });

  it('starts paused outside every window', () => {
    now = new Date(2024, 0, 6, 12, 0); // Saturday, not in a mon-fri window
    scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-18:00'), setPaused, now: () => now });
    scheduler.start();
    expect(paused).toEqual([true]);
    expect(scheduler.isServing).toBe(false);
  });

  it('starts serving within a window once the engine reports ready, pausing first rather than assuming readiness', async () => {
    now = new Date(2024, 0, 1, 12, 0); // Monday, within 09:00-18:00
    scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-18:00'), setPaused, isReady: async () => true, now: () => now });
    scheduler.start();
    // Paused at once, synchronously, before the async isReady() check ever resolves: a cold
    // engine must never be handed work in the gap between start() and the first ready answer.
    expect(paused).toEqual([true]);
    expect(scheduler.isServing).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(paused).toEqual([true, false]);
    expect(scheduler.isServing).toBe(true);
  });

  it('cold startup inside a window stays paused through several not-ready polls before serving', async () => {
    now = new Date(2024, 0, 1, 12, 0); // Monday, within 09:00-18:00
    let readyCalls = 0;
    const isReady = async (): Promise<boolean> => {
      readyCalls += 1;
      return readyCalls >= 3;
    };
    scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-18:00'), setPaused, isReady, readyPollMs: 1_000, now: () => now });
    scheduler.start();
    expect(paused).toEqual([true]); // paused from the very first instant, never briefly unpaused
    expect(scheduler.isServing).toBe(false);

    await vi.advanceTimersByTimeAsync(0); // first (false) isReady() settles
    expect(scheduler.isServing).toBe(false);
    expect(paused).toEqual([true]); // still only the one, initial pause call

    await vi.advanceTimersByTimeAsync(1_000); // second poll, still not ready
    expect(scheduler.isServing).toBe(false);
    expect(paused).toEqual([true]);

    await vi.advanceTimersByTimeAsync(1_000); // third poll: ready
    expect(scheduler.isServing).toBe(true);
    expect(paused).toEqual([true, false]);
    expect(readyCalls).toBe(3);
  });

  it('drains for 2 minutes once a window ends, pausing new work at once', async () => {
    now = new Date(2024, 0, 1, 12, 0);
    scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-18:00'), setPaused, isReady: async () => true, onDrainComplete: () => { drained += 1; }, now: () => now });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.isServing).toBe(true);

    now = new Date(2024, 0, 1, 18, 0); // the window's end
    scheduler.evaluateNow();
    expect(paused.at(-1)).toBe(true); // new work refused immediately, before any drain delay
    expect(drained).toBe(0);

    await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
    expect(drained).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(drained).toBe(1);
  });

  it.each([
    [30_000, 90_000],
    [2 * 60_000, 0],
    [3 * 60 * 60_000, 0],
  ])('drains from when the window ended, when that is noticed %i ms late', async (late, left) => {
    now = new Date(2024, 0, 1, 17, 59);
    scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-18:00'), setPaused, onDrainComplete: () => { drained += 1; }, now: () => now });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    now = new Date(new Date(2024, 0, 1, 18, 0).getTime() + late);
    scheduler.evaluateNow();
    if (left > 0) {
      await vi.advanceTimersByTimeAsync(left - 1);
      expect(drained).toBe(0);
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(drained).toBe(1);
  });

  it('cancels a pending drain if a new window opens before it elapses', async () => {
    now = new Date(2024, 0, 1, 18, 0, 1);
    scheduler = new ComputeWindowScheduler({
      windows: parseComputeWindows('mon-fri 09:00-10:00;mon-fri 10:30-18:00'),
      setPaused,
      isReady: async () => true,
      onDrainComplete: () => { drained += 1; },
      now: () => now,
    });
    scheduler.start(); // outside both windows
    expect(scheduler.isServing).toBe(false);

    now = new Date(2024, 0, 1, 9, 30); // within the first window
    scheduler.evaluateNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.isServing).toBe(true);

    now = new Date(2024, 0, 1, 10, 0); // window ends; draining starts
    scheduler.evaluateNow();
    expect(paused.at(-1)).toBe(true);

    now = new Date(2024, 0, 1, 10, 30); // the second window opens before the drain elapses
    scheduler.evaluateNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.isServing).toBe(true);

    await vi.advanceTimersByTimeAsync(2 * 60_000 + 1_000);
    expect(drained).toBe(0); // the cancelled drain never fired
  });

  it('defers taking new work at a window\'s start until the engine reports ready, polling until then', async () => {
    now = new Date(2024, 0, 1, 8, 0); // before the window opens
    let readyCalls = 0;
    const isReady = async (): Promise<boolean> => {
      readyCalls += 1;
      return readyCalls >= 3;
    };
    scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-18:00'), setPaused, isReady, readyPollMs: 1_000, now: () => now });
    scheduler.start();
    expect(paused).toEqual([true]);

    now = new Date(2024, 0, 1, 9, 0); // the window opens
    scheduler.evaluateNow();
    await vi.advanceTimersByTimeAsync(0); // let the first (false) isReady() settle
    expect(scheduler.isServing).toBe(false); // not ready yet: still refusing new work
    expect(paused.at(-1)).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000); // second poll, still not ready
    expect(scheduler.isServing).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000); // third poll: ready
    expect(scheduler.isServing).toBe(true);
    expect(paused.at(-1)).toBe(false);
    expect(readyCalls).toBe(3);
  });

  it('never unpauses when the clock jumped past the window while the engine was getting ready', async () => {
    now = new Date(2024, 0, 1, 9, 30);
    let ready = (_value: boolean): void => {};
    scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-10:00'), setPaused, isReady: () => new Promise((resolve) => { ready = resolve; }), now: () => now });
    scheduler.start();
    now = new Date(2024, 0, 1, 11, 0); // no timer has fired since
    ready(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.isServing).toBe(false);
    expect(paused).not.toContain(false);
  });

  it('does nothing when asked to look again after stop()', async () => {
    now = new Date(2024, 0, 1, 9, 30);
    scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-10:00'), setPaused, now: () => now });
    scheduler.start();
    scheduler.stop();
    paused.length = 0;
    scheduler.evaluateNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(paused).toEqual([]);
  });

  it('never resumes new work if the window closes again before the engine became ready', async () => {
    now = new Date(2024, 0, 1, 8, 0);
    const isReady = async (): Promise<boolean> => false; // never ready in this test
    scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-10:00'), setPaused, isReady, readyPollMs: 1_000, now: () => now });
    scheduler.start();

    now = new Date(2024, 0, 1, 9, 0); // window opens
    scheduler.evaluateNow();
    await vi.advanceTimersByTimeAsync(0);

    now = new Date(2024, 0, 1, 10, 0); // window closes again before isReady ever returned true
    scheduler.evaluateNow();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(scheduler.isServing).toBe(false);
    expect(paused.at(-1)).toBe(true);
  });

  describe('automatic rearming at the real boundary (no manual evaluateNow())', () => {
    /** Sets the fake clock, which the scheduler reads and its timers run on. */
    function startAt(at: Date): void {
      vi.setSystemTime(at);
    }
    const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

    it('starts serving on its own the instant a window opens, without a manual evaluateNow() call', async () => {
      startAt(new Date(2024, 0, 1, 8, 59, 59, 800)); // 200ms before Monday's 09:00 window opens
      scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-18:00'), setPaused, isReady: async () => true });
      scheduler.start();
      expect(scheduler.isServing).toBe(false);
      await advance(100); // still 100ms early
      expect(scheduler.isServing).toBe(false);
      await advance(150); // crosses 09:00:00.000 on its own, well past the scheduled fire time
      expect(scheduler.isServing).toBe(true);
    });

    it('pauses on its own the instant a window closes, without a manual evaluateNow() call', async () => {
      startAt(new Date(2024, 0, 1, 17, 59, 59, 800)); // 200ms before the 18:00 close
      scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-18:00'), setPaused, isReady: async () => true });
      scheduler.start();
      await vi.advanceTimersByTimeAsync(0); // already inside the window at start(): let the initial beginServing() settle
      expect(scheduler.isServing).toBe(true);
      await advance(100);
      expect(scheduler.isServing).toBe(true);
      await advance(150); // crosses 18:00:00.000 on its own, well past the scheduled fire time
      expect(scheduler.isServing).toBe(false);
    });

    it('keeps rearming across several real boundaries with a fixed one-shot delay computed only once at start, not a resettable interval', async () => {
      // A bug that computes the repeat cadence once from the gap to the FIRST boundary and then
      // keeps reusing it would correctly catch this window's close (a few ms away) but then miss
      // the next day's much-later open by the same small amount every time; rearming from the real
      // clock at every firing catches both.
      startAt(new Date(2024, 0, 1, 17, 59, 59, 950)); // 50ms before Monday's window closes
      scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon-fri 09:00-18:00'), setPaused, isReady: async () => true });
      scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(scheduler.isServing).toBe(true);
      await advance(100); // crosses Monday's 18:00:00 close
      expect(scheduler.isServing).toBe(false);
      // Tuesday's window opens almost 15 hours later: a stale ~50-100ms cadence would need
      // thousands of ticks to reach it; the rearmed timer schedules straight for it in one hop.
      const msUntilTuesdayOpen = new Date(2024, 0, 2, 9, 0, 0, 0).getTime() - Date.now();
      await advance(msUntilTuesdayOpen - 50);
      expect(scheduler.isServing).toBe(false);
      await advance(100);
      expect(scheduler.isServing).toBe(true);
    });
  });

  describe('daylight-saving transitions', () => {
    let originalTz: string | undefined;

    beforeEach(() => {
      originalTz = process.env['TZ'];
      // A zone that actually observes DST: real-world local-time arithmetic, not the test
      // runner's own zone (which may have none at all, hiding the bug this guards against).
      process.env['TZ'] = 'America/New_York';
    });

    afterEach(() => {
      process.env['TZ'] = originalTz;
    });

    /** Sets the fake clock, which the scheduler reads and its timers run on. */
    function startAt(at: Date): void {
      vi.setSystemTime(at);
    }
    const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

    it('closes a window on the real elapsed time, not a flat 1,440-minutes-a-day count, across a spring-forward transition', async () => {
      // 2024-03-10: America/New_York's clocks spring forward from 02:00 to 03:00, so this day has
      // only 23 real hours. A flat count would compute this "00:00-04:00" window's close as 4
      // elapsed hours after midnight; the real wall-clock boundary at 04:00 is only 3 elapsed hours
      // away, so a worker using the flat count would wrongly keep serving for the missing hour.
      const open = new Date(2024, 2, 10, 0, 0, 0, 0);
      const close = new Date(2024, 2, 10, 4, 0, 0, 0);
      expect(close.getTime() - open.getTime()).toBe(3 * 3_600_000); // confirms this zone's DST data: 3 real hours, not 4
      startAt(open);
      scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('daily 00:00-04:00'), setPaused, isReady: async () => true });
      scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(scheduler.isServing).toBe(true);
      await advance(3 * 3_600_000 - 100); // real elapsed time, 100ms short of the actual close
      expect(scheduler.isServing).toBe(true);
      await advance(200); // crosses the real 04:00 boundary
      expect(scheduler.isServing).toBe(false);
    });

    it('closes a window on the real elapsed time across a fall-back transition, which runs long by an hour', async () => {
      // 2024-11-03: America/New_York's clocks fall back from 02:00 to 01:00, so this day has 25
      // real hours. A flat count would compute this window's close as 4 elapsed hours after
      // midnight, well before the real wall-clock boundary at 04:00, which is 5 elapsed hours away.
      const open = new Date(2024, 10, 3, 0, 0, 0, 0);
      const close = new Date(2024, 10, 3, 4, 0, 0, 0);
      expect(close.getTime() - open.getTime()).toBe(5 * 3_600_000); // confirms this zone's DST data: 5 real hours, not 4
      startAt(open);
      scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('daily 00:00-04:00'), setPaused, isReady: async () => true });
      scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(scheduler.isServing).toBe(true);
      await advance(5 * 3_600_000 - 100); // real elapsed time, 100ms short of the actual close
      expect(scheduler.isServing).toBe(true);
      await advance(200); // crosses the real 04:00 boundary
      expect(scheduler.isServing).toBe(false);
    });
  });

  describe('edges a timer cannot compute ahead', () => {
    let originalTz: string | undefined;

    beforeEach(() => {
      originalTz = process.env['TZ'];
      process.env['TZ'] = 'America/New_York';
    });

    afterEach(() => {
      process.env['TZ'] = originalTz;
    });

    async function startServing(at: Date, spec: string): Promise<void> {
      vi.setSystemTime(at);
      scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows(spec), setPaused, isReady: async () => true });
      scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
    }

    it('closes at once when the clock springs past a window end inside the skipped hour', async () => {
      // 01:59 is followed by 03:00 on 2024-03-10, so 02:30 never happens.
      await startServing(new Date(2024, 2, 10, 1, 59, 0), 'daily 00:00-02:30');
      expect(scheduler!.isServing).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000 + 100);
      expect(new Date().getHours()).toBe(3);
      expect(scheduler!.isServing).toBe(false);
    });

    it('follows a window start inside the repeated hour both times round', async () => {
      // 01:59 EDT is followed by 01:00 EST on 2024-11-03.
      await startServing(new Date(2024, 10, 3, 1, 45, 0), 'daily 01:30-03:00');
      expect(scheduler!.isServing).toBe(true);
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 100); // back to 01:00
      expect(scheduler!.isServing).toBe(false);
      await vi.advanceTimersByTimeAsync(30 * 60_000); // 01:30 again
      expect(scheduler!.isServing).toBe(true);
    });

    it('serves through midnight across a split overnight window', async () => {
      await startServing(new Date(2024, 0, 1, 23, 58, 0), 'mon 22:00-24:00;tue 00:00-06:00');
      paused.length = 0;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(scheduler!.isServing).toBe(true);
      expect(paused).toEqual([]);
    });
  });
});
