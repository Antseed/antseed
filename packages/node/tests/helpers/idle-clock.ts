import { vi } from 'vitest';

/** How often what is ready to run gets its turn before the clock moves: messages between the two stacks take one each. */
const TURNS_BEFORE_A_STEP = 10;

/**
 * Nothing waits in real time: once all that is ready has run, the clock goes straight to the next timer. Timers fire in the
 * same order and at the same times as they would otherwise, by `Date.now()` too. Wait with `until`, not with `vi.waitFor`,
 * which polls in real time. Returns what sets the real clock again.
 */
export function skipIdleTime(): () => void {
  const turn = setImmediate;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  let running = true;
  void (async () => {
    while (running) {
      for (let turns = 0; turns < TURNS_BEFORE_A_STEP; turns += 1) await new Promise<void>((resolve) => { turn(resolve); });
      if (running) vi.advanceTimersToNextTimer();
    }
  })();
  return () => {
    running = false;
    vi.useRealTimers();
  };
}

/** `vi.waitFor` by the clock the test runs on. */
export async function until(check: () => void, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return check();
    } catch (err) {
      if (Date.now() >= deadline) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
