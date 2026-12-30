/** A seller still to ask for one request. */
export interface QueuedSeller<T> {
  selected: T
  /** Its place in the ranking, from 0. */
  index: number
  /** Tries it already had for this request. */
  tries: number
  /** `Date.now()` before which it is not asked again. */
  notBefore: number
  /** Waits behind every other retry. */
  lastResort?: true
}

function goesBefore(a: QueuedSeller<unknown>, b: QueuedSeller<unknown>): boolean {
  if (a.lastResort !== b.lastResort) return !a.lastResort
  return a.notBefore < b.notBefore || (a.notBefore === b.notBefore && a.index < b.index)
}

/**
 * The sellers left for one request: those not asked yet, in ranked order, and
 * the busy ones waiting for their retry. `canServe` is read at each call, so a
 * seller it stops accepting is passed over from then on.
 */
export class SellerQueue<T> {
  private readonly untried: QueuedSeller<T>[]
  private readonly waiting: QueuedSeller<T>[] = []

  constructor(ranked: readonly T[], private readonly canServe: (seller: QueuedSeller<T>) => boolean) {
    this.untried = ranked.map((selected, index) => ({ selected, index, tries: 0, notBefore: 0 }))
  }

  /** Whether any seller may still be asked. */
  hasRemaining(): boolean {
    const canServe = (seller: QueuedSeller<T>): boolean => this.canServe(seller)
    return this.untried.some(canServe) || this.waiting.some(canServe)
  }

  /** Whether a seller not asked yet may still be asked and passes `accepts`. */
  hasUntried(accepts: (seller: QueuedSeller<T>) => boolean): boolean {
    return this.untried.some((seller) => this.canServe(seller) && accepts(seller))
  }

  nextUntried(): QueuedSeller<T> | undefined {
    return this.untried.find((seller) => this.canServe(seller))
  }

  /** Whether a busy seller waits for its retry and may still be asked. */
  hasRetry(): boolean {
    return this.waiting.some((seller) => this.canServe(seller))
  }

  /** The retry that is due first, a last resort after all others; the better rank goes first among equals. */
  nextRetry(): QueuedSeller<T> | undefined {
    let next: QueuedSeller<T> | undefined
    for (const seller of this.waiting) {
      if (this.canServe(seller) && (!next || goesBefore(seller, next))) next = seller
    }
    return next
  }

  /** Asks a busy seller again later, with one more try behind it. */
  retryLater(seller: QueuedSeller<T>, tries: number, notBefore: number): void {
    this.waiting.push({ ...seller, tries, notBefore })
  }

  /** Asks a busy seller again only after every other retry. */
  retryLast(seller: QueuedSeller<T>, tries: number): void {
    this.waiting.push({ ...seller, tries, notBefore: 0, lastResort: true })
  }

  /**
   * Takes the next seller to ask: a waiting one, unless there is none or
   * `untriedFirst`. `onPassedOver` gets the untried sellers dropped on the way
   * because they can no longer serve.
   */
  take(untriedFirst: boolean, onPassedOver: (selected: T) => void): QueuedSeller<T> | undefined {
    for (let next = this.untried[0]; next && !this.canServe(next); next = this.untried[0]) {
      this.untried.shift()
      onPassedOver(next.selected)
    }
    const retry = this.nextRetry()
    if (!retry || (untriedFirst && this.untried.length > 0)) return this.untried.shift()
    this.waiting.splice(this.waiting.indexOf(retry), 1)
    return retry
  }
}
