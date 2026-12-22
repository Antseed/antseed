/**
 * What the chain says of a buyer's payment channels, read when a page or an
 * app asks and remembered by this process. A row's status in the buyer's
 * store only says whether the buyer still uses the session: a channel it gave
 * up on can stay open on chain with its reserve locked.
 */
import type { AntsChainConfig } from '@antseed/ants'
import { readChannelStates } from './console-api/handlers/wallet-chain.js'
import { CLOSED_STATUSES, record, type ChannelChainState } from './console-api/handlers/wallet-mapping.js'

const READ_TTL_MS = 30_000
/** A request waits this long for the chain, then gets the last known states. */
const MAX_WAIT_MS = 3_000

type ReadStates = (chain: AntsChainConfig, ids: string[], sellers: ReadonlyMap<string, string>) => Promise<Map<string, ChannelChainState>>
/** A buyer row; `says` is what it reports of the channel's end. */
interface Row { id: string; seller: string; closed: boolean; says: string }
/** The last state read, and the latest read: what the row said, when it ended and whether it failed. */
interface Known { state?: ChannelChainState; says: string; round: number; readAt: number; failed: boolean }

/** Without a current answer the row counts where it can know more: a reserve can land after "no record", and the buyer can see a channel close. */
const lastState = (known: Known | undefined, row: Row): ChannelChainState | undefined =>
  known?.state?.status === 0 || (row.closed && known?.says !== row.says) ? undefined : known?.state

export class ChannelStateReader {
  private readonly known = new Map<string, Known>()
  private readonly inFlight = new Map<string, { round: number; done: Promise<void> }>()
  private round = 0

  constructor(private readonly readStates: ReadStates, private readonly now: () => number = Date.now) {}

  /** After a transaction: only a read that begins from now on counts. */
  expire(): void {
    this.round++
  }

  /**
   * The states of the channels in a `GET /_antseed/channels` body, reading
   * those with no current answer. `confirmed` is false while any has none.
   */
  async read(channelsBody: unknown, resolveChain: () => Promise<AntsChainConfig>): Promise<{ states: Map<string, ChannelChainState>; confirmed: boolean }> {
    const at = this.now()
    const list = record(channelsBody)['channels']
    const rows: Row[] = (Array.isArray(list) ? list : []).map(record).map((row) => ({
      id: String(row['channelId'] ?? row['sessionId'] ?? ''), seller: String(row['seller'] ?? ''), closed: CLOSED_STATUSES.has(String(row['status'])), says: `${row['status']} ${row['settledAmount']}`,
    })).filter((row) => row.id)
    // Settled (2) and timed out (3) are final: never read again.
    const isRead = ({ id, says }: Row): boolean => {
      const known = this.known.get(id)
      return known !== undefined && ((known.state?.status ?? 0) > 1 || (known.round === this.round && known.says === says && known.readAt >= at - READ_TTL_MS))
    }
    const due = rows.filter((row) => !isRead(row))
    const unasked = due.filter(({ id }) => this.inFlight.get(id)?.round !== this.round)
    if (unasked.length > 0) {
      const flight = { round: this.round, done: this.load(unasked, resolveChain, this.round) }
      for (const { id } of unasked) this.inFlight.set(id, flight)
      void flight.done.then(() => { for (const { id } of unasked) if (this.inFlight.get(id) === flight) this.inFlight.delete(id) })
    }
    const done = new Set(due.map(({ id }) => this.inFlight.get(id)?.done))
    await Promise.race([Promise.all(done), new Promise((resolve) => { setTimeout(resolve, MAX_WAIT_MS).unref() })])
    const states = new Map<string, ChannelChainState>()
    let confirmed = true
    for (const row of rows) {
      const known = this.known.get(row.id)
      const current = isRead(row) && !known?.failed
      confirmed &&= current
      const state = current ? known?.state : lastState(known, row)
      if (state) states.set(row.id, state)
    }
    return { states, confirmed }
  }

  private async load(rows: Row[], resolveChain: () => Promise<AntsChainConfig>, round: number): Promise<void> {
    let read = new Map<string, ChannelChainState>()
    try {
      read = await this.readStates(await resolveChain(), rows.map((row) => row.id), new Map(rows.map((row) => [row.id, row.seller])))
    } catch {
      // Unreadable chain: each channel keeps its last state, unconfirmed.
    }
    for (const row of rows) {
      const last = this.known.get(row.id)
      if (last && last.round > round) continue // a later read already answered
      const state = read.get(row.id)
      // The chain never deletes a channel: "no record" of one seen open is a wrong read.
      const failed = !state || (state.status === 0 && last?.state?.status === 1)
      this.known.set(row.id, { state: failed ? lastState(last, row) : state, says: row.says, round, readAt: this.now(), failed })
    }
  }
}

/** One per process, so the console and the key balances share their reads. */
export const sharedChannelStates = new ChannelStateReader((chain, ids, sellers) => readChannelStates(chain, ids, sellers))
