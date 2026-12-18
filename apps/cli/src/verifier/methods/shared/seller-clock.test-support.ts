import type { SellerClock } from './seller-clock.js'

/**
 * The audited seller's clock as the audit keeps it: its total time runs except in the auditor's own off-clock waits,
 * `leave` says how much of it is left from then on, and `offClockWaits` counts the waits run off it.
 */
export function totalClock(): Required<Omit<SellerClock, 'idleMs'>> & { offClockWaits: number; leave(ms: number): void; dispose(): void } {
  const stop = new AbortController()
  let off = 0
  let left: number | null = null
  let since = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  const run = (): void => {
    if (left === null || off > 0 || timer || stop.signal.aborted) return
    since = performance.now()
    timer = setTimeout(() => stop.abort(new Error('the audit\'s longest time is up')), left)
  }
  const hold = (): void => {
    if (!timer) return
    clearTimeout(timer)
    timer = null
    left = Math.max(0, left! - Math.max(0, performance.now() - since))
  }
  const clock = {
    signal: stop.signal,
    offClockWaits: 0,
    start: () => stop.signal,
    finish: () => {},
    async offClock<T>(fn: () => Promise<T>): Promise<T> {
      clock.offClockWaits += 1
      hold()
      off += 1
      try {
        return await fn()
      } finally {
        off -= 1
        run()
      }
    },
    leave(ms: number): void {
      left = ms
      run()
    },
    dispose(): void {
      if (timer) clearTimeout(timer)
    },
  }
  return clock
}
