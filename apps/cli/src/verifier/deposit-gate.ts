import { formatUsdcAmount } from './pre-run-checks.js'
import { SerialOperationQueue } from './audit-concurrency.js'
import { sleep } from './utils.js'

/** The buyer's deposit, as the chain has it. */
export interface BuyerDeposit {
  availableUsdc: bigint
  /** Locked in payment channels until their sellers settle. */
  lockedUsdc: bigint
}

const RECHECK_MS = 30_000

/**
 * Lets a run start a seller's audit only while the free deposit covers the reserve of its payment channel. Every new
 * channel locks one until its seller settles, and without it the buyer refuses the audit's requests.
 */
export class DepositGate {
  private readonly queue = new SerialOperationQueue()
  private readonly started = new Set<string>()

  constructor(private readonly input: {
    reserveUsdc: bigint
    deposit: () => Promise<BuyerDeposit>
    /** The sellers (lower case) the buyer has an open payment channel with. */
    openChannels: () => Promise<ReadonlySet<string>>
    say: (line: string) => void
    /** Told what is missing when a pause starts, and null once the deposit is read to cover it again. */
    onPause?: (missing: string | null) => Promise<void>
    /** Called at every look at the deposit during a pause. */
    whilePaused?: () => void
    /** Whether the run starts no further audit, so nothing is waited for. */
    isOver: () => Promise<boolean>
    sleepFn?: (delayMs: number) => Promise<void>
  }) {}

  /** Runs one seller's audit once its channel can be opened; null when the run ended before that. */
  async run<T>(peerId: string, audit: () => Promise<T>): Promise<T | null> {
    const seller = peerId.toLowerCase()
    const hasChannel = await this.input.openChannels().then((open) => open.has(seller), () => false)
    if (!hasChannel && !await this.queue.run(() => this.admit(seller))) return null
    try {
      return await audit()
    } finally {
      this.started.delete(seller)
    }
  }

  private async admit(seller: string): Promise<boolean> {
    for (let isPaused = false; ; isPaused = true) {
      // A chain that can't be read stops nothing here: the buyer itself then goes on without this check too.
      const missing = await this.missing().catch(() => undefined)
      if (!missing) {
        if (isPaused && missing === null) await this.input.onPause?.(null)
        if (isPaused) this.input.say('The buyer deposit has enough free money again: the audits go on.')
        this.started.add(seller)
        return true
      }
      if (!isPaused) {
        this.input.say(missing)
        await this.input.onPause?.(missing)
      }
      this.input.whilePaused?.()
      if (await this.input.isOver()) return false
      await (this.input.sleepFn ?? sleep)(RECHECK_MS)
    }
  }

  /** Why an audit that needs a new channel can't start now, or null. */
  private async missing(): Promise<string | null> {
    // An audit that has just started may not have opened its channel yet. Read before the balance: a channel that opens in
    // between is then counted twice, never not at all.
    const openChannels = await this.input.openChannels()
    const opening = [...this.started].filter((entry) => !openChannels.has(entry)).length
    const { availableUsdc, lockedUsdc } = await this.input.deposit()
    const needed = this.input.reserveUsdc * BigInt(opening + 1)
    if (availableUsdc >= needed) return null
    return `Paused before the next seller: ${formatUsdcAmount(availableUsdc)} of the buyer deposit is free and ${formatUsdcAmount(lockedUsdc)} is locked in payment channels. `
      + `${formatUsdcAmount(needed)} must be free (${formatUsdcAmount(this.input.reserveUsdc)} for each new channel${opening > 0 ? `, ${opening} of them being opened now` : ''}). `
      + 'The audits go on once sellers settle their channels, you close some (antseed buyer channels close <channelId>), or you deposit more (antseed buyer deposit).'
  }
}
