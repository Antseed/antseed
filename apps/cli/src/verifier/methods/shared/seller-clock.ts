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
