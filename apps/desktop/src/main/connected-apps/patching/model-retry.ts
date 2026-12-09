/**
 * Re-reading the model list for an app a reconnect left with none.
 *
 * A reconnect (at launch, after a gateway, key or privacy change) that can't
 * read the gateway's models keeps each app's saved list. An app that picks
 * only from its config's list and has none saved yet (its first connect, or
 * after quit took a local gateway's patch off) is then written with no
 * models, so it can't be used, and nothing would read the list again until
 * the next reconnect. This reads it again a few times, further apart each
 * time, and re-patches that app once the gateway answers.
 */

/** Delays before each retry: about four minutes in all, then the app shows the error. */
export const MODEL_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000, 120_000];

export type ModelRetryDeps = {
  /** Re-patches the app with a fresh read of the list; its write schedules the next retry if the list still can't be read. */
  retry: (name: string) => void;
  /** Every retry is used up. */
  giveUp: (name: string) => void;
  delaysMs?: readonly number[];
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

export type ModelRetry = {
  /**
   * Schedules a retry for `name`. `continued` is set by the retry's own write:
   * it counts as the next attempt. Any other write starts over at the first delay.
   */
  schedule: (name: string, options?: { continued?: boolean }) => void;
  /** A write that has the list, a disconnect: no retry for `name`. */
  clear: (name: string) => void;
  /** Quit: no retry for any app. */
  clearAll: () => void;
  /** Whether a retry is waiting for `name`. */
  pending: (name: string) => boolean;
};

export function createModelRetry({
  retry,
  giveUp,
  delaysMs = MODEL_RETRY_DELAYS_MS,
  setTimer = (run, ms) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}: ModelRetryDeps): ModelRetry {
  // `attempt` is the index of the delay last scheduled; it survives the timer firing so the retry's write can continue from it.
  const retries = new Map<string, { attempt: number; timer: unknown | null }>();
  const clear = (name: string): void => {
    const entry = retries.get(name);
    if (entry?.timer) clearTimer(entry.timer);
    retries.delete(name);
  };
  return {
    schedule(name, { continued = false } = {}) {
      const previous = retries.get(name);
      const attempt = continued && previous ? previous.attempt + 1 : 0;
      clear(name);
      const delay = delaysMs[attempt];
      if (delay === undefined) {
        giveUp(name);
        return;
      }
      const entry: { attempt: number; timer: unknown | null } = { attempt, timer: null };
      entry.timer = setTimer(() => {
        entry.timer = null;
        retry(name);
      }, delay);
      retries.set(name, entry);
    },
    clear,
    clearAll() {
      for (const name of [...retries.keys()]) clear(name);
    },
    pending: (name) => retries.get(name)?.timer != null,
  };
}
