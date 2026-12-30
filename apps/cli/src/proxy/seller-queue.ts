/** A seller still to ask for one request. */
export interface QueuedSeller<T> {
  selected: T
  /** Its place in the ranking, from 0. */
  index: number
  /** Tries it already had for this request. */
  tries: number
  /** `Date.now()` before which it is not asked again. */
  notBefore: number
}

/**
 * The sellers left for one request: those not asked yet, in ranked order, and
 * the busy ones waiting for their retry. `canServe` is read at each call, so a
 * seller it stops accepting is passed over from then on.
 */
export class SellerQueue<T> {
  private readonly untried: QueuedSeller<T>[]
  private readonly waiting: QueuedSeller<T>[] = []

  constructor(ranked: readonly T[], private readonly canServe: (selected: T) => boolean) {
    this.untried = ranked.map((selected, index) => ({ selected, index, tries: 0, notBefore: 0 }))
  }

  /** Every seller that may still be asked. */
  remaining(): QueuedSeller<T>[] {
    return [...this.untried, ...this.waiting].filter(({ selected }) => this.canServe(selected))
  }

  nextUntried(): QueuedSeller<T> | undefined {
    return this.untried.find(({ selected }) => this.canServe(selected))
  }

  /** The retry that is due first; the better rank goes first among equals. */
  nextRetry(): QueuedSeller<T> | undefined {
    let next: QueuedSeller<T> | undefined
    for (const seller of this.waiting) {
      if (!this.canServe(seller.selected)) continue
      if (!next || seller.notBefore < next.notBefore || (seller.notBefore === next.notBefore && seller.index < next.index)) next = seller
    }
    return next
  }

  /** Asks a busy seller again later, with one more try behind it. */
  retryLater(seller: QueuedSeller<T>, tries: number, notBefore: number): void {
    this.waiting.push({ ...seller, tries, notBefore })
  }

  /**
   * Takes the next seller to ask: a waiting one, unless there is none or
   * `untriedFirst`. `onPassedOver` gets the untried sellers dropped on the way
   * because they can no longer serve.
   */
  take(untriedFirst: boolean, onPassedOver: (selected: T) => void): QueuedSeller<T> | undefined {
    for (let next = this.untried[0]; next && !this.canServe(next.selected); next = this.untried[0]) {
      this.untried.shift()
      onPassedOver(next.selected)
    }
    const retry = this.nextRetry()
    if (!retry || untriedFirst) return this.untried.shift()
    this.waiting.splice(this.waiting.indexOf(retry), 1)
    return retry
  }
}
