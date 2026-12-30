/**
 * What the chain says of a buyer's payment channels, read when the console
 * asks and remembered by this process. A row's status in the buyer's
 * store only says whether the buyer still uses the session: a channel it gave
 * up on can stay open on chain with its reserve locked.
 */
import type { AntsChainConfig } from '@antseed/ants'
import { fourAtOnce, markFinal, readChannelStates, sellersInUse, toParts } from './console-api/handlers/wallet-chain.js'
import { record, type ChannelChainState } from './console-api/handlers/wallet-mapping.js'

const READ_TTL_MS = 30_000
/** A request waits this long for the chain, then gets the last known states. */
const MAX_WAIT_MS = 3_000

type States = Map<string, ChannelChainState>
/** `onRead` may get some of the states early; `final` and `missingAt` can still be set on those. */
export type ReadStates = (chain: AntsChainConfig, ids: string[], sellers: ReadonlyMap<string, string>, onRead: (found: States) => void, buyer?: string | null) => Promise<States>
interface Row { channelId: string; seller: string; status: string; deadline: number }
/** Channels read together. Their answers count from when the last one is in: a scan slower than the interval would never be complete otherwise. */
interface Pass { round: number; partsLeft: number; endedAt?: number }
/** The last state read, and the latest read: the row's status then, its pass and whether it failed. */
interface Known { state?: ChannelChainState; status: string; pass: Pass; failed: boolean }

/** Without a current answer the row counts where it can know more: a reserve can land after "no record", and its status can change. */
const lastState = (known: Known | undefined, row: Row): ChannelChainState | undefined =>
  known?.state?.status === 0 || known?.status !== row.status ? undefined : known.state

/** No reserve can land in a block past the deadline. */
const isPast = (blockTime: number | undefined, { deadline }: Row): boolean => deadline > 0 && (blockTime ?? 0) > deadline

const readFromChain: ReadStates = async (chain, ids, sellers, onRead, buyer) => markFinal(chain, await readChannelStates(chain, ids, sellers, undefined, onRead, buyer))

export class ChannelStateReader {
  private readonly known = new Map<string, Known>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private round = 0

  constructor(private readonly readStates: ReadStates = readFromChain, private readonly now: () => number = Date.now) {}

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
    const round = this.round
    const list = record(channelsBody)['channels']
    const rows: Row[] = (Array.isArray(list) ? list : []).map(record).map((row) => ({
      channelId: String(row['channelId'] ?? row['sessionId'] ?? ''), seller: String(row['seller'] ?? ''), status: String(row['status']), deadline: Number(row['deadline'] ?? 0),
    })).filter((row) => row.channelId)
    // One that ended for good is never read again, or every refresh would read the whole history. What a seller's own contract has can still change.
    const isRead = (row: Row): boolean => {
      const known = this.known.get(row.channelId)
      if (!known) return false
      return known.state?.final || (known.state?.contract !== null && isPast(known.state?.missingAt, row)) || (known.pass.round === this.round && known.status === row.status && (known.pass.endedAt ?? at) >= at - READ_TTL_MS)
    }
    let inTime = true
    const waited = new Promise<void>((resolve) => { setTimeout(() => { inTime = false; resolve() }, MAX_WAIT_MS).unref() })
    const ask = async (due: Row[]): Promise<void> => {
      const unasked = due.filter(({ channelId }) => !this.inFlight.has(channelId))
      if (unasked.length > 0) this.start(unasked, resolveChain, buyer)
      const parts = new Map<Promise<void>, Row[]>()
      for (const row of due) {
        const ended = this.inFlight.get(row.channelId)!
        parts.set(ended, [...(parts.get(ended) ?? []), row])
      }
      await Promise.all([...parts].map(async ([ended, part]) => {
        await ended
        // What was already on its way when `expire` was called does not count: a read that began after it asks for those again,
        // each part as soon as it can.
        const old = part.filter((row) => !isRead(row) && this.known.get(row.channelId)?.pass.round !== round)
        if (inTime && round === this.round && old.length > 0) await ask(old)
      }))
    }
    await Promise.race([ask(rows.filter((row) => !isRead(row))), waited])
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

  private start(rows: Row[], resolveChain: () => Promise<AntsChainConfig>, buyer: string | null | undefined): void {
    // Its own copy: the contract in use is looked up once for each.
    const chain = resolveChain().then((resolved) => ({ ...resolved }))
    const parts = toParts(rows).map((part) => {
      let end = (): void => {}
      const ended = new Promise<void>((resolve) => { end = resolve })
      for (const { channelId } of part) this.inFlight.set(channelId, ended)
      return { part, end }
    })
    const pass: Pass = { round: this.round, partsLeft: parts.length }
    // The next part begins once this one has the contract in use: a seller's own contract can be slow.
    void fourAtOnce(parts, ({ part, end }) => new Promise((next) => {
      void this.load(part, chain, pass, buyer, next).then(() => {
        for (const { channelId } of part) this.inFlight.delete(channelId)
        if (--pass.partsLeft === 0) pass.endedAt = this.now()
        end()
      })
    }))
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
    // has one then. Unless the contract in use has changed since, or the block of its reserve was dropped and it can no longer land:
    // for one seen on the contract in use, a finalized block has to say so.
    const checked = state?.contract === null ? state.missed?.contract ?? last?.contract : state?.contract
    const missing = last?.contract ? checked === last.contract && (state?.status === 0 || state?.contract === null) : state?.status === 0
    const failed = !state || (last !== undefined && missing && !isPast(last.contract ? state.missingAt : state.blockTime, row))
    this.known.set(row.channelId, { state: failed ? last : state, status: row.status, pass, failed })
  }
}
