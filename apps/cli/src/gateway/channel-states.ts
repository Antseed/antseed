/**
 * What the chain says of a buyer's payment channels, read when the console
 * asks and remembered by this process. A row's status in the buyer's
 * store only says whether the buyer still uses the session: a channel it gave
 * up on can stay open on chain with its reserve locked.
 */
import type { AntsChainConfig } from '@antseed/ants'
import { inParts, sellersInUse } from './console-api/handlers/wallet-chain.js'
import { record, type ChannelChainState } from './console-api/handlers/wallet-mapping.js'

const READ_TTL_MS = 30_000
/** A request waits this long for the chain, then gets the last known states. */
const MAX_WAIT_MS = 3_000

type States = Map<string, ChannelChainState>
/** `onRead` may get some of the states early; `final` and `missingAt` can still be set on those. */
type ReadStates = (chain: AntsChainConfig, ids: string[], sellers: ReadonlyMap<string, string>, onRead: (found: States) => void, buyer?: string | null) => Promise<States>
interface Row { channelId: string; seller: string; status: string; deadline: number }
/** Channels read together. Their answers count from when the last one is in: a scan slower than the interval would never be complete otherwise. */
interface Pass { round: number; endedAt?: number }
/** The last state read, and the latest read: the row's status then, its pass and whether it failed. */
interface Known { state?: ChannelChainState; status: string; pass: Pass; failed: boolean }

/** Without a current answer the row counts where it can know more: a reserve can land after "no record", and its status can change. */
const lastState = (known: Known | undefined, row: Row): ChannelChainState | undefined =>
  known?.state?.status === 0 || known?.status !== row.status ? undefined : known.state

/** No reserve can land in a block past the deadline. */
const isPast = (blockTime: number | undefined, { deadline }: Row): boolean => deadline > 0 && (blockTime ?? 0) > deadline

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
   * `landing` until a block past its deadline has no record of one: only then can its reserve no longer show up.
   * `buyer` is the wallet the channels are of.
   */
  async read(channelsBody: unknown, resolveChain: () => Promise<AntsChainConfig>, buyer?: string | null): Promise<{ states: States; confirmed: boolean; landing: boolean }> {
    const at = this.now()
    const list = record(channelsBody)['channels']
    const rows: Row[] = (Array.isArray(list) ? list : []).map(record).map((row) => ({
      channelId: String(row['channelId'] ?? row['sessionId'] ?? ''), seller: String(row['seller'] ?? ''), status: String(row['status']), deadline: Number(row['deadline'] ?? 0),
    })).filter((row) => row.channelId)
    // One that ended for good is never read again, or every refresh would read the whole history.
    const isRead = (row: Row): boolean => {
      const known = this.known.get(row.channelId)
      if (!known) return false
      return known.state?.final || isPast(known.state?.missingAt, row) || (known.pass.round === this.round && known.status === row.status && (known.pass.endedAt ?? at) >= at - READ_TTL_MS)
    }
    const due = rows.filter((row) => !isRead(row))
    const unasked = due.filter(({ channelId }) => !this.inFlight.has(channelId))
    if (unasked.length > 0) {
      const pass: Pass = { round: this.round }
      // Its own copy: the contract in use is looked up once for each.
      const chain = resolveChain().then((resolved) => ({ ...resolved }))
      const loads: Array<Promise<void>> = []
      // The next part begins once this one has the contract in use: a seller's own contract can be slow.
      const done = inParts(unasked, (part) => new Promise((next) => { loads.push(this.load(part, chain, pass, buyer, next)) }))
        .then(() => Promise.all(loads))
        .then(() => {
          pass.endedAt = this.now()
          for (const { channelId } of unasked) this.inFlight.delete(channelId)
        })
      for (const { channelId } of unasked) this.inFlight.set(channelId, done)
    }
    const done = new Set(due.map(({ channelId }) => this.inFlight.get(channelId)))
    await Promise.race([Promise.all(done), new Promise((resolve) => { setTimeout(resolve, MAX_WAIT_MS).unref() })])
    const states: States = new Map()
    let confirmed = true
    let landing = false
    for (const row of rows) {
      const known = this.known.get(row.channelId)
      const current = isRead(row) && !known?.failed
      confirmed &&= current
      const state = current ? known?.state : lastState(known, row)
      if (state) states.set(row.channelId, state)
      // Also where a contract only the seller names has it: the reserve can still land on the one in use.
      landing ||= state !== undefined && (state.status === 0 || state.contract === null) && row.deadline > 0 && !isPast(state.blockTime, row)
    }
    return { states, confirmed, landing }
  }

  private async load(rows: Row[], chain: Promise<AntsChainConfig>, pass: Pass, buyer: string | null | undefined, next: () => void): Promise<void> {
    const left = new Set(rows)
    const keep = (read: States): void => {
      for (const row of left) if (read.has(row.channelId) && left.delete(row)) this.keep(row, read.get(row.channelId), pass)
    }
    try {
      keep(await this.readStates(await chain, rows.map((row) => row.channelId), sellersInUse(rows), (found) => { keep(found); next() }, buyer))
    } catch {
      // Unreadable chain: each channel keeps its last state, unconfirmed.
    }
    for (const row of left) this.keep(row, undefined, pass)
    next()
  }

  private keep(row: Row, state: ChannelChainState | undefined, pass: Pass): void {
    const last = lastState(this.known.get(row.channelId), row)
    // The chain never deletes a channel: "no record" of one seen before is a wrong read, also when a contract only the seller names
    // has one then. Unless the contract in use has changed since, or the block of its reserve was dropped and it can no longer land.
    const missing = state?.contract === null ? Boolean(last?.contract) || state.status === 0 : state?.status === 0 && (last?.contract ?? state.contract) === state.contract
    const failed = !state || (last !== undefined && missing && !isPast(state.blockTime, row))
    this.known.set(row.channelId, { state: failed ? last : state, status: row.status, pass, failed })
  }
}
