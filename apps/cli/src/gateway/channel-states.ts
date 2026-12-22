/**
 * What the chain says of a buyer's payment channels, read when the console
 * asks and remembered by this process. A row's status in the buyer's
 * store only says whether the buyer still uses the session: a channel it gave
 * up on can stay open on chain with its reserve locked.
 */
import type { AntsChainConfig } from '@antseed/ants'
import { inParts } from './console-api/handlers/wallet-chain.js'
import { OPEN_STATUSES, record, type ChannelChainState } from './console-api/handlers/wallet-mapping.js'

const READ_TTL_MS = 30_000
/** How long after its deadline a reserve may still show up here: the block read can be older than this clock. */
const RESERVE_LANDING_GRACE_SECS = 5 * 60
/** A request waits this long for the chain, then gets the last known states. */
const MAX_WAIT_MS = 3_000

type States = Map<string, ChannelChainState>
/** `onRead` may get some of the states early. */
type ReadStates = (chain: AntsChainConfig, ids: string[], sellers: ReadonlyMap<string, string>, onRead: (found: States) => void) => Promise<States>
interface Row { id: string; seller: string; status: string; deadline: number }
/** The last state read, and the latest read: the row's status then, when it ended and whether it failed. */
interface Known { state?: ChannelChainState; status: string; round: number; readAt: number; failed: boolean }

/** Without a current answer the row counts where it can know more: a reserve can land after "no record", and its status can change. */
const lastState = (known: Known | undefined, row: Row): ChannelChainState | undefined =>
  known?.state?.status === 0 || known?.status !== row.status ? undefined : known.state

export class ChannelStateReader {
  private readonly known = new Map<string, Known>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private round = 0

  constructor(private readonly readStates: ReadStates, private readonly now: () => number = Date.now) {}

  /** After a transaction: only a read that begins from now on counts, once one still running ends (the provider would share its calls). */
  expire(): void {
    this.round++
  }

  /**
   * The states of the channels in a `GET /_antseed/channels` body, reading
   * those with no current answer. `confirmed` is false while any has none;
   * `landing` while a reserve can still show up for one with no record.
   */
  async read(channelsBody: unknown, resolveChain: () => Promise<AntsChainConfig>): Promise<{ states: States; confirmed: boolean; landing: boolean }> {
    const at = this.now()
    const list = record(channelsBody)['channels']
    const rows: Row[] = (Array.isArray(list) ? list : []).map(record).map((row) => ({
      id: String(row['channelId'] ?? row['sessionId'] ?? ''), seller: String(row['seller'] ?? ''), status: String(row['status']), deadline: Number(row['deadline'] ?? 0),
    })).filter((row) => row.id)
    // Settled (2) and timed out (3) are final: never read again.
    const isRead = ({ id, status }: Row): boolean => {
      const known = this.known.get(id)
      return known !== undefined && ((known.state?.status ?? 0) > 1 || (known.round === this.round && known.status === status && known.readAt >= at - READ_TTL_MS))
    }
    const due = rows.filter((row) => !isRead(row))
    const unasked = due.filter(({ id }) => !this.inFlight.has(id))
    if (unasked.length > 0) {
      const round = this.round
      const chain = resolveChain()
      const done = inParts(unasked, (part) => this.load(part, chain, round))
      for (const { id } of unasked) this.inFlight.set(id, done)
    }
    const done = new Set(due.map(({ id }) => this.inFlight.get(id)))
    await Promise.race([Promise.all(done), new Promise((resolve) => { setTimeout(resolve, MAX_WAIT_MS).unref() })])
    const states: States = new Map()
    let confirmed = true
    let landing = false
    for (const row of rows) {
      const known = this.known.get(row.id)
      const current = isRead(row) && !known?.failed
      confirmed &&= current
      const state = current ? known?.state : lastState(known, row)
      if (state) states.set(row.id, state)
      landing ||= state?.status === 0 && row.deadline > 0 && known!.readAt <= (row.deadline + RESERVE_LANDING_GRACE_SECS) * 1000
    }
    return { states, confirmed, landing }
  }

  private async load(rows: Row[], chain: Promise<AntsChainConfig>, round: number): Promise<void> {
    const left = new Set(rows)
    const keep = (read: States): void => {
      for (const row of left) if (read.has(row.id) && left.delete(row)) this.keep(row, read.get(row.id), round)
    }
    // A retired row is not looked up on a contract its seller names: nothing there can return this wallet's funds.
    const sellers = new Map(rows.filter((row) => OPEN_STATUSES.has(row.status)).map((row) => [row.id, row.seller]))
    try {
      keep(await this.readStates(await chain, rows.map((row) => row.id), sellers, keep))
    } catch {
      // Unreadable chain: each channel keeps its last state, unconfirmed.
    }
    for (const row of left) this.keep(row, undefined, round)
  }

  private keep(row: Row, state: ChannelChainState | undefined, round: number): void {
    this.inFlight.delete(row.id)
    const last = lastState(this.known.get(row.id), row)
    // The chain never deletes a channel: "no record" of one seen open is a wrong read.
    // Unless the contract in use has changed since.
    const failed = !state || (state.status === 0 && last?.status === 1 && (last.contract ?? state.contract) === state.contract)
    this.known.set(row.id, { state: failed ? last : state, status: row.status, round, readAt: this.now(), failed })
  }
}
