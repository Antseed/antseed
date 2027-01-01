/**
 * The audited seller's clock, the same for every test (`LazyAuditDeadline` in `model-run.ts`): it runs only while a
 * request to the seller is out, as for question batches, so the auditor's own waiting (the reference, a free request
 * slot, the model's other sellers) is never counted as the seller's silence.
 */
export interface SellerClock {
  /** Aborted when the audit stops: the seller was silent too long, or the audit's longest time is up. */
  signal: AbortSignal
  /** A request to the seller goes out; returns the signal it stops on. */
  start(): AbortSignal
  /** That request came back; `answered` when the seller answered it. */
  finish(answered: boolean): void
  /**
   * Runs a wait the auditor makes on purpose (the billing check's pauses between calls) off the audit's total time as
   * well: the total clock stops while it runs and no request to the seller is out.
   */
  offClock?<T>(fn: () => Promise<T>): Promise<T>
  /** How long the seller may stay silent with a request out before the audit stops; absent when the clock has no such limit. */
  readonly idleMs?: number
}

/** Runs `work` off the audit's total time when the clock can (`SellerClock.offClock`), else as it is. */
export function runOffClock<T>(clock: SellerClock | undefined, work: () => Promise<T>): Promise<T> {
  return clock?.offClock ? clock.offClock(work) : work()
}

/**
 * The idle budget of a seller clock, shared by the audit's clock (`LazyAuditDeadline` in `model-run.ts`) and the long
 * probe's (`boundedProbeClock`): it runs only while a request to the seller is out. The first request out arms it; an
 * answer gives the seller its whole `idleMs` again, and a request that came back unanswered uses up the time it ran.
 * Once no request is out it stops, keeping the time left. `onExpire` fires when the time left runs out with a request
 * out; never after `close`.
 */
export interface IdleBudgetTracker {
  /** How many requests to the seller are out. */
  readonly inFlight: number
  /** A request to the seller goes out. */
  start(): void
  /** That request came back; `answered` when the seller answered it. */
  finish(answered: boolean): void
  /** Ends the budget for good: no timer is armed after it. */
  close(): void
}

export function createIdleBudgetTracker(idleMs: number, onExpire: () => void): IdleBudgetTracker {
  let inFlight = 0
  let idleLeftMs = idleMs
  let runningSince = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let closed = false
  const clear = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
  }
  const arm = (): void => {
    clear()
    if (closed) return
    runningSince = performance.now()
    timer = setTimeout(() => {
      timer = null
      if (!closed) onExpire()
    }, idleLeftMs)
  }
  return {
    get inFlight() {
      return inFlight
    },
    start() {
      inFlight += 1
      if (inFlight === 1) arm()
    },
    finish(answered) {
      if (inFlight === 0) return
      inFlight -= 1
      if (answered) idleLeftMs = idleMs
      else idleLeftMs = Math.max(0, idleLeftMs - Math.max(0, performance.now() - runningSince))
      if (inFlight > 0) arm()
      else clear()
    },
    close() {
      closed = true
      clear()
    },
  }
}
