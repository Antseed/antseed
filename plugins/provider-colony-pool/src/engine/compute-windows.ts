/**
 * `--compute-windows`: a worker serves only within configured local-time
 * windows. Outside one it is paused (no new work, as `PoolWorker.setPaused`
 * already does for "the owner is using the machine"); a window ending gives
 * work already in flight up to `drainMs` (default 2 minutes) before this
 * worker is told to stop fully, and a window starting does not resume new
 * work until `isReady` says so, so a cold engine is never handed a request
 * before it can answer one.
 */

/** Sunday is 0, Saturday is 6 (`Date.getDay()`). */
export interface ComputeWindow {
  /** Minutes since local midnight the window opens, 0-1439. */
  startMinute: number;
  /** Minutes since local midnight the window closes, exclusive; must be greater than `startMinute` (a window never spans midnight). */
  endMinute: number;
  /** Days this window applies; every day when absent. */
  days?: readonly number[];
}

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export const MINUTES_PER_DAY = 24 * 60;

/** Every minute of every day: an "always" window, for a caller that wants readiness gating (pause-until-ready, drain-on-exit) without actually restricting when a worker serves. */
export const ALWAYS_WINDOW: ComputeWindow = { startMinute: 0, endMinute: MINUTES_PER_DAY };

function parseTimeOfDay(text: string): number {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!match) throw new Error(`Invalid time of day "${text}"; expected HH:MM`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function parseDays(text: string): number[] {
  const days = new Set<number>();
  for (const part of text.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean)) {
    const range = part.split('-');
    if (range.length === 2) {
      const [from, to] = range.map((name) => DAY_NAMES.indexOf(name as (typeof DAY_NAMES)[number]));
      if (from === undefined || to === undefined || from === -1 || to === -1) throw new Error(`Invalid day range "${part}"`);
      for (let d = from; ; d = (d + 1) % 7) {
        days.add(d);
        if (d === to) break;
      }
    } else {
      const day = DAY_NAMES.indexOf(part as (typeof DAY_NAMES)[number]);
      if (day === -1) throw new Error(`Invalid day "${part}"`);
      days.add(day);
    }
  }
  return [...days];
}

/**
 * Parses `--compute-windows`: semicolon-separated windows, each
 * `<days> <start>-<end>` (`days` a comma list of day names or ranges, e.g.
 * `mon-fri`, or `daily`), times as `HH:MM` in the machine's local time. A
 * window never spans midnight; schedule two for an overnight shift, e.g.
 * `mon-fri 22:00-23:59;tue-sat 00:00-06:00`.
 */
export function parseComputeWindows(raw: string): ComputeWindow[] {
  return raw.split(';').map((part) => part.trim()).filter(Boolean).map((entry) => {
    const parsed = /^(\S+)\s+(\S+)-(\S+)$/.exec(entry);
    if (!parsed) throw new Error(`Invalid --compute-windows entry "${entry}"; expected "<days> <HH:MM>-<HH:MM>"`);
    const [, daysText, startText, endText] = parsed as unknown as [string, string, string, string];
    const startMinute = parseTimeOfDay(startText);
    const endMinute = parseTimeOfDay(endText);
    if (endMinute <= startMinute) throw new Error(`Invalid --compute-windows entry "${entry}": its window must end after it starts (it may not cross midnight; split it into two)`);
    const days = daysText.toLowerCase() === 'daily' || daysText === '*' ? undefined : parseDays(daysText);
    return { startMinute, endMinute, ...(days ? { days } : {}) };
  });
}

export function isWithinWindows(windows: readonly ComputeWindow[], at: Date): boolean {
  const day = at.getDay();
  const minute = at.getHours() * 60 + at.getMinutes();
  return windows.some((w) => (w.days === undefined || w.days.includes(day)) && minute >= w.startMinute && minute < w.endMinute);
}

/**
 * Milliseconds until the next real instant that could change
 * `isWithinWindows`'s answer; null for no windows at all. Built from actual
 * `Date` arithmetic (a candidate instant's timestamp minus `at`'s), never a
 * flat `offset * MINUTES_PER_DAY + edge` minute count: that arithmetic
 * assumes every day has exactly 1,440 real minutes, which a daylight-saving
 * transition day does not (23 or 25 real hours, not 24). On a spring-forward
 * day, a window like `00:00-04:00` evaluated at local midnight would compute
 * a 4-hour timeout by that count while the wall clock only takes 3 real
 * elapsed hours to reach 04:00, leaving the worker serving an hour past its
 * configured close; passing each candidate's actual local wall-clock fields
 * to the `Date` constructor lets the platform's own timezone rules place it
 * at the correct real instant, DST included, so the real elapsed
 * milliseconds are always correct regardless of what the day in between does.
 */
function msUntilNextEdge(windows: readonly ComputeWindow[], at: Date): number | null {
  if (windows.length === 0) return null;
  let best: number | null = null;
  for (let offsetDays = 0; offsetDays <= 7; offsetDays += 1) {
    for (const w of windows) {
      for (const edgeMinute of [w.startMinute, w.endMinute]) {
        // Date normalizes an out-of-range day-of-month or a minute above 59 by rolling into the
        // next month or hour itself, DST included: this is a real instant, not minute arithmetic.
        const candidate = new Date(at.getFullYear(), at.getMonth(), at.getDate() + offsetDays, 0, edgeMinute, 0, 0);
        if (w.days !== undefined && !w.days.includes(candidate.getDay())) continue;
        const delta = candidate.getTime() - at.getTime();
        if (delta > 0 && (best === null || delta < best)) best = delta;
      }
    }
  }
  return best;
}

export interface ComputeWindowSchedulerOptions {
  windows: readonly ComputeWindow[];
  /** Stop or resume taking new work; called with `true` the instant a window ends, and `false` once a new one both started and `isReady` (below) agrees. */
  setPaused: (paused: boolean) => void;
  /** Resolves true once the engine can take new work; polled at the start of a window. Always ready when absent. */
  isReady?: () => Promise<boolean>;
  /** How long work already running gets after a window ends before `onDrainComplete` fires (default 2 minutes). */
  drainMs?: number;
  /** Called once `drainMs` elapses after a window ended, unless a new window opened first. */
  onDrainComplete?: () => void;
  /** How often `isReady` is retried while waiting for a window's start (default 5s). */
  readyPollMs?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

/**
 * Drives `setPaused` on `windows`' schedule. `start()` sets the correct
 * initial state at once (paused outside every window, serving and already
 * ready within one); after that, call `evaluateNow()` on a timer (or let
 * `start()` run its own) to react to a window opening or closing.
 */
export class ComputeWindowScheduler {
  private readonly opts: ComputeWindowSchedulerOptions;
  private inWindow = false;
  private serving = false;
  private readying = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: ComputeWindowSchedulerOptions) {
    this.opts = opts;
  }

  /** Whether `setPaused(false)` has been called and no later pause has overridden it. */
  get isServing(): boolean {
    return this.serving;
  }

  start(): void {
    this.inWindow = isWithinWindows(this.opts.windows, this.clock());
    // Always pause first, even when already inside a window: a window's
    // start is never assumed ready. beginServing() unpauses once isReady
    // actually agrees, so the worker is never handed new work in the gap
    // between this call and that answer (a cold engine's startup).
    this.pause();
    if (this.inWindow) void this.beginServing();
    this.armTimer();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = null;
  }

  /**
   * Re-checks the schedule against the current clock now, instead of
   * waiting for the next tick; safe to call from a test. Returns at once:
   * a window's start waits for `isReady` in the background (so a window
   * closing again while that wait runs is still noticed right away,
   * instead of queuing behind it), and `isServing` and `setPaused` report
   * the outcome once it is known. Always rearms the automatic timer at the
   * end, targeting the next real boundary from the clock as of this call,
   * so a manual call (from a test, or this timer firing) never leaves the
   * automatic check stuck on a stale cadence.
   */
  evaluateNow(): void {
    const within = isWithinWindows(this.opts.windows, this.clock());
    if (within !== this.inWindow) {
      this.inWindow = within;
      if (within) void this.beginServing();
      else this.endServing();
    }
    this.armTimer();
  }

  /**
   * Schedules exactly one future `evaluateNow()` call, at the next moment
   * `isWithinWindows` could answer differently, recomputed from the clock
   * every time (never a fixed repeating interval): a run that computed this
   * once at `start()` and then polled on that same cadence forever can let
   * the real boundary pass well before (or get checked well after) it
   * actually arrives, letting work in past a window's close or holding it
   * closed well past a window's open, by however far that first computed
   * cadence happened to be off from the real edge.
   */
  private armTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const msToEdge = msUntilNextEdge(this.opts.windows, this.clock());
    if (msToEdge === null) return; // no windows at all: the answer can never change
    // A little past the boundary, never under it: isWithinWindows's own comparisons (>= start,
    // < end) already put the edge instant itself in the new state, so firing exactly on time
    // would already see it correctly; the small margin is only to keep a timer that fires a hair
    // early (rounding, event-loop jitter) from evaluating one tick before the real instant.
    const ms = Math.max(5, msToEdge + 5);
    this.timer = setTimeout(() => this.evaluateNow(), ms);
    this.timer.unref?.();
  }

  private pause(): void {
    this.serving = false;
    this.opts.setPaused(true);
  }

  private endServing(): void {
    this.log('compute window ended; refusing new work');
    this.pause();
    if (this.drainTimer) clearTimeout(this.drainTimer);
    const drainMs = this.opts.drainMs ?? 2 * 60_000;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.opts.onDrainComplete?.();
    }, drainMs);
    this.drainTimer.unref?.();
  }

  private async beginServing(): Promise<void> {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    if (this.readying) return;
    this.readying = true;
    this.log('compute window starting; waiting for the engine to be ready');
    try {
      const isReady = this.opts.isReady;
      while (isReady && this.inWindow) {
        const ready = await isReady().catch(() => false);
        if (ready) break;
        await this.sleep(this.opts.readyPollMs ?? 5_000);
      }
      if (!this.inWindow) return; // the window closed again before the engine became ready
      this.log('compute window ready; serving');
      this.serving = true;
      this.opts.setPaused(false);
    } finally {
      this.readying = false;
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private clock(): Date {
    return this.opts.now?.() ?? new Date();
  }

  private log(line: string): void {
    this.opts.log?.(`[compute-windows] ${line}`);
  }
}
