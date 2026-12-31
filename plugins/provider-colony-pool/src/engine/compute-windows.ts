/**
 * `--compute-windows`: a worker serves only within configured local-time
 * windows. Outside one it is paused (no new work, as `PoolWorker.setPaused`
 * already does for "the owner is using the machine"); a window ending gives
 * work already in flight up to `drainMs` (default 2 minutes) before the drain
 * callback cancels any requests still in flight (the worker stays joined and
 * paused), and a window starting does not resume new
 * work until `isReady` says so, so a cold engine is never handed a request
 * before it can answer one.
 */

/** Sunday is 0, Saturday is 6 (`Date.getDay()`). */
export interface ComputeWindow {
  /** Minutes since local midnight the window opens, 0-1439. */
  startMinute: number;
  /** Minutes since local midnight the window closes, exclusive, up to 1440 (`24:00`); must be greater than `startMinute` (a window never spans midnight). */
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
  if (days.size === 0) throw new Error(`Invalid day list "${text}"`);
  return [...days];
}

/**
 * Parses `--compute-windows`: semicolon-separated windows, each
 * `<days> <start>-<end>` (`days` a comma list of day names or ranges, e.g.
 * `mon-fri`, or `daily`), times as `HH:MM` in the machine's local time. A
 * window never spans midnight; schedule two for an overnight shift, ending the
 * first at `24:00` (accepted as an end only), e.g.
 * `mon-fri 22:00-24:00;tue-sat 00:00-06:00`.
 */
export function parseComputeWindows(raw: string): ComputeWindow[] {
  const entries = raw.split(';').map((part) => part.trim()).filter(Boolean);
  if (entries.length === 0) throw new Error('--compute-windows needs at least one "<days> <HH:MM>-<HH:MM>" entry');
  return entries.map((entry) => {
    const parsed = /^(\S+)\s+(\S+)-(\S+)$/.exec(entry);
    if (!parsed) throw new Error(`Invalid --compute-windows entry "${entry}"; expected "<days> <HH:MM>-<HH:MM>"`);
    const [, daysText = '', startText = '', endText = ''] = parsed;
    const startMinute = parseTimeOfDay(startText);
    const endMinute = endText === '24:00' ? MINUTES_PER_DAY : parseTimeOfDay(endText);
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

/** How long ago the last window before `at`, a time outside every window, ended; looks back no further than `limitMs`. */
function msSinceWindowEnd(windows: readonly ComputeWindow[], at: Date, limitMs: number): number {
  // Windows end on whole minutes, so step back through those.
  let end = at.getTime() - (at.getTime() % 60_000);
  while (at.getTime() - end < limitMs && !isWithinWindows(windows, new Date(end - 1))) end -= 60_000;
  return at.getTime() - end;
}

export interface ComputeWindowSchedulerOptions {
  windows: readonly ComputeWindow[];
  /** Stop or resume taking new work; called with `true` the instant a window ends, and `false` once a new one both started and `isReady` (below) agrees. */
  setPaused: (paused: boolean) => void;
  /** Resolves true once the engine can take new work; polled at the start of a window. Always ready when absent. */
  isReady?: () => Promise<boolean>;
  /** How long work already running gets from a window's end before `onDrainComplete` fires (default 2 minutes). */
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
 * ready within one); after that its own timer checks the clock at every
 * minute boundary to react to a window opening or closing.
 */
export class ComputeWindowScheduler {
  private readonly opts: ComputeWindowSchedulerOptions;
  private inWindow = false;
  private serving = false;
  private readying = false;
  private stopped = false;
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
    this.stopped = false;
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
    this.stopped = true;
    this.inWindow = false; // ends a readiness wait still under way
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
   * the outcome once it is known.
   */
  evaluateNow(): void {
    if (this.stopped) return;
    const within = isWithinWindows(this.opts.windows, this.clock());
    if (within !== this.inWindow) {
      this.inWindow = within;
      if (within) void this.beginServing();
      else this.endServing();
    }
    this.armTimer();
  }

  /**
   * Checks again just after the next minute of the clock. Every window edge,
   * daylight-saving jump and time-zone offset falls on a whole minute, so this
   * needs no arithmetic about when the next edge is, and a clock that was
   * changed or a machine that slept is caught up with within a minute.
   */
  private armTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    // The few milliseconds past the boundary cover a timer that fires a hair early.
    this.timer = setTimeout(() => this.evaluateNow(), 60_000 - (this.clock().getTime() % 60_000) + 5);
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
    // The drain runs from when the window ended, which may be well before anyone looked.
    const drainMs = this.opts.drainMs ?? 2 * 60_000;
    const left = Math.max(0, drainMs - msSinceWindowEnd(this.opts.windows, this.clock(), drainMs));
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.opts.onDrainComplete?.();
    }, left);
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
      this.evaluateNow(); // the clock may have moved past the window's end since the timer last looked
      if (!this.inWindow) return;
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
