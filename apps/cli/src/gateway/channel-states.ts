/**
 * What the chain says of a buyer's payment channels, read when a page or an
 * app asks and remembered by this process. A row's status in the buyer's
 * store only says whether the buyer still uses the session: a channel it gave
 * up on can stay open on chain with its reserve locked.
 */
import type { AntsChainConfig } from '@antseed/ants'
import { readChannelStates } from './console-api/handlers/wallet-chain.js'
import { OPEN_STATUSES, record, type ChannelChainState } from './console-api/handlers/wallet-mapping.js'

const READ_TTL_MS = 30_000
/** A retired row the chain has no record of is read again this often: that answer may have been wrong. */
const MISSING_TTL_MS = 10 * 60_000
/** Channels per read (ten Multicall3 calls). The next requests read the rest of a longer history. */
export const MAX_CHANNELS_PER_READ = 800
/** A request waits this long for the chain, then gets the last known states. */
const MAX_WAIT_MS = 3_000

type ReadStates = (chain: AntsChainConfig, ids: string[], sellers: ReadonlyMap<string, string>) => Promise<Map<string, ChannelChainState>>
interface Row { id: string; seller: string; inUse: boolean }

export class ChannelStateReader {
  /** By channel id. `state` is the last one read, `failed` that the latest read of it did not answer. */
  private readonly known = new Map<string, { state?: ChannelChainState; readAt: number; failed: boolean }>()
  /** Reads run one at a time, so requests asking together share them. */
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly readStates: ReadStates, private readonly now: () => number = Date.now) {}

  /**
   * The states of the channels in a `GET /_antseed/channels` body.
   * `confirmed` is false while any of them is unread or its latest read
   * failed; the last known states are returned then. `fresh` re-reads the
   * open ones now, after a transaction.
   */
  async read(channelsBody: unknown, resolveChain: () => Promise<AntsChainConfig>, fresh = false): Promise<{ states: Map<string, ChannelChainState>; confirmed: boolean }> {
    const list = record(channelsBody)['channels']
    const rows = (Array.isArray(list) ? list : []).map(record).map((row): Row => ({
      id: String(row['channelId'] ?? row['sessionId'] ?? ''), seller: String(row['seller'] ?? ''), inUse: OPEN_STATUSES.has(String(row['status'])),
    })).filter((row) => row.id)
    const pass = this.queue.then(() => this.pass(rows, resolveChain, fresh))
    this.queue = pass
    let confirmed = await Promise.race([pass.then(() => true), new Promise<boolean>((resolve) => { setTimeout(resolve, MAX_WAIT_MS, false).unref() })])
    const states = new Map<string, ChannelChainState>()
    for (const { id } of rows) {
      const known = this.known.get(id)
      if (known?.state) states.set(id, known.state)
      if (!known?.state || known.failed) confirmed = false
    }
    return { states, confirmed }
  }

  private async pass(rows: Row[], resolveChain: () => Promise<AntsChainConfig>, fresh: boolean): Promise<void> {
    const at = this.now()
    const due = rows.filter(({ id, inUse }) => {
      const known = this.known.get(id)
      const status = known?.state?.status
      if (!known) return true
      if (status === 2 || status === 3) return false // settled or timed out: final
      return at - known.readAt >= (status === 0 && !inUse && !known.failed ? MISSING_TTL_MS : fresh ? 0 : READ_TTL_MS)
    })
    // Channels that can hold funds first, then those not asked for the longest.
    const later = (row: Row): number => (row.inUse || this.known.get(row.id)?.state?.status === 1 ? 0 : 1)
    const batch = due.sort((a, b) => later(a) - later(b) || (this.known.get(a.id)?.readAt ?? 0) - (this.known.get(b.id)?.readAt ?? 0)).slice(0, MAX_CHANNELS_PER_READ)
    if (batch.length === 0) return
    let read = new Map<string, ChannelChainState>()
    try {
      read = await this.readStates(await resolveChain(), batch.map((row) => row.id), new Map(batch.filter((row) => row.seller).map((row) => [row.id, row.seller])))
    } catch {
      // Unreadable chain: each channel keeps its last state, unconfirmed.
    }
    const readAt = this.now()
    for (const { id } of batch) {
      const last = this.known.get(id)?.state
      const state = read.get(id)
      // The chain never deletes a channel: "no record" of one seen open is a wrong read.
      const failed = !state || (state.status === 0 && last?.status === 1)
      this.known.set(id, { ...(failed ? (last ? { state: last } : {}) : { state }), readAt, failed })
    }
  }
}

/** One per process, so the console and the key balances share their reads. */
export const sharedChannelStates = new ChannelStateReader((chain, ids, sellers) => readChannelStates(chain, ids, sellers))
