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

  it('refuses a malformed entry, time or day name', () => {
    expect(() => parseComputeWindows('mon-fri')).toThrow(/Invalid --compute-windows entry/);
    expect(() => parseComputeWindows('mon-fri 25:00-26:00')).toThrow(/Invalid time of day/);
    expect(() => parseComputeWindows('funday 09:00-10:00')).toThrow(/Invalid day/);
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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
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
    await vi.runAllTimersAsync();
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
    await vi.runAllTimersAsync();
    expect(scheduler.isServing).toBe(true);

    now = new Date(2024, 0, 1, 18, 0, 1); // just past the window's end
    scheduler.evaluateNow();
    expect(paused.at(-1)).toBe(true); // new work refused immediately, before any drain delay
    expect(drained).toBe(0);

    await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
    expect(drained).toBe(0);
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
    await vi.runAllTimersAsync();
    expect(scheduler.isServing).toBe(true);

    now = new Date(2024, 0, 1, 10, 0); // window ends; draining starts
    scheduler.evaluateNow();
    expect(paused.at(-1)).toBe(true);

    now = new Date(2024, 0, 1, 10, 30); // the second window opens before the drain elapses
    scheduler.evaluateNow();
    await vi.runAllTimersAsync();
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
});
