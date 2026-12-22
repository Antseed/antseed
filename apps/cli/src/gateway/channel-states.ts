/**
 * What the chain says of a buyer's payment channels, read when a page or an
 * app asks and remembered by this process. A row's status in the buyer's
 * store only says whether the buyer still uses the session: a channel it gave
 * up on can stay open on chain with its reserve locked.
 */
import type { AntsChainConfig } from '@antseed/ants'
import { readChannelStates } from './console-api/handlers/wallet-chain.js'
import { record, type ChannelChainState } from './console-api/handlers/wallet-mapping.js'

const READ_TTL_MS = 30_000
/** For a channel the chain had no record of after its reserve deadline: it can no longer open. */
const NEVER_OPENED_TTL_MS = 10 * 60_000
/** A request waits this long for the chain, then gets the last known states. */
const MAX_WAIT_MS = 3_000

type ReadStates = (chain: AntsChainConfig, ids: string[], sellers: ReadonlyMap<string, string>) => Promise<Map<string, ChannelChainState>>

export class ChannelStateReader {
  /** By channel id: the last state read, and when the latest read of it began and whether that one answered. */
  private readonly known = new Map<string, { state?: ChannelChainState; readAt: number; failed: boolean }>()
  private readonly inFlight = new Map<string, { startedAt: number; done: Promise<void> }>()
  private expiredAt = 0

  constructor(private readonly readStates: ReadStates, private readonly now: () => number = Date.now) {}

  /** After a transaction: only a read that begins from now on counts. */
  expire(): void {
    this.expiredAt = this.now()
  }

  /**
   * The states of the channels in a `GET /_antseed/channels` body, reading
   * those with no current answer. `confirmed` is false while any of them has
   * none; its last known state, if any, is returned then.
   */
  async read(channelsBody: unknown, resolveChain: () => Promise<AntsChainConfig>): Promise<{ states: Map<string, ChannelChainState>; confirmed: boolean }> {
    const at = this.now()
    const list = record(channelsBody)['channels']
    const rows = (Array.isArray(list) ? list : []).map(record).map((row) => {
      const id = String(row['channelId'] ?? row['sessionId'] ?? '')
      const known = this.known.get(id)
      const neverOpened = known?.state?.status === 0 && known.readAt > Number(row['deadline'] || Infinity) * 1000 + READ_TTL_MS
      return { id, seller: String(row['seller'] ?? ''), since: Math.max(this.expiredAt, at - (neverOpened ? NEVER_OPENED_TTL_MS : READ_TTL_MS)) }
    }).filter((row) => row.id)
    // Settled (2) and timed out (3) are final: never read again.
    const isRead = ({ id, since }: { id: string; since: number }): boolean => {
      const known = this.known.get(id)
      return known !== undefined && ((known.state?.status ?? 0) > 1 || known.readAt >= since)
    }
    const due = rows.filter((row) => !isRead(row))
    const unasked = due.filter(({ id, since }) => (this.inFlight.get(id)?.startedAt ?? -1) < since)
    if (unasked.length > 0) {
      const flight = { startedAt: at, done: this.load(unasked, resolveChain, at) }
      for (const { id } of unasked) this.inFlight.set(id, flight)
      void flight.done.then(() => { for (const { id } of unasked) if (this.inFlight.get(id) === flight) this.inFlight.delete(id) })
    }
    if (due.length > 0) {
      const done = new Set(due.map(({ id }) => this.inFlight.get(id)?.done))
      await Promise.race([Promise.all(done), new Promise((resolve) => { setTimeout(resolve, MAX_WAIT_MS).unref() })])
    }
    const states = new Map<string, ChannelChainState>()
    for (const { id } of rows) {
      const state = this.known.get(id)?.state
      if (state) states.set(id, state)
    }
    return { states, confirmed: rows.every((row) => isRead(row) && !this.known.get(row.id)?.failed) }
  }

  private async load(rows: Array<{ id: string; seller: string }>, resolveChain: () => Promise<AntsChainConfig>, readAt: number): Promise<void> {
    let read = new Map<string, ChannelChainState>()
    try {
      read = await this.readStates(await resolveChain(), rows.map((row) => row.id), new Map(rows.map((row) => [row.id, row.seller])))
    } catch {
      // Unreadable chain: each channel keeps its last state, unconfirmed.
    }
    for (const { id } of rows) {
      const last = this.known.get(id)
      if (last && last.readAt > readAt) continue // a later read already answered
      const state = read.get(id)
      // The chain never deletes a channel: "no record" of one seen open is a wrong read.
      const failed = !state || (state.status === 0 && last?.state?.status === 1)
      this.known.set(id, { state: failed ? last?.state : state, readAt, failed })
    }
  }
}

/** One per process, so the console and the key balances share their reads. */
export const sharedChannelStates = new ChannelStateReader((chain, ids, sellers) => readChannelStates(chain, ids, sellers))
