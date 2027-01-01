import { closureFromChain, type ChainReading } from './channel-reconcile.js';
import { classifyOnChainChannel } from './channel-session-state.js';
import { CHANNEL_STATUS, type StoredChannel } from './channel-store-types.js';
import type { ChannelsClient } from './channels-client.js';
import { debugWarn } from './debug.js';
import { buyerFault, faultCodeOf } from './errors.js';

type Limit = 'reserve' | 'spend';

/** The chain reads a total budget needs to see how a channel ended. */
export type BudgetChannelReader = Pick<ChannelsClient, 'getSession' | 'getFinalizedBlock'>;

/** Gives back what was claimed. Calling it again does nothing. */
type ReleaseClaim = () => void;

/**
 * `channel` as it is to be stored over `stored`: with the highest reserve and
 * the last deadline either of them knows of. The other reserve fields are what
 * can be replayed, and a replay of the opening lowers them on purpose. A row
 * stored before the highest reserve was kept stays marked as uncertain.
 */
export function withHighestReserve(channel: StoredChannel, stored: StoredChannel | null): StoredChannel {
  const highest = maxOf([channel, stored].flatMap((row) => (row ? reservesOf(row) : [])));
  const uncertain = channel.reserveUncertain || (stored !== null && hasUncertainReserve(stored));
  return {
    ...channel,
    deadline: Math.max(channel.deadline, stored?.deadline ?? 0),
    ...(highest > 0n ? { highestReserveAmount: highest.toString() } : {}),
    ...(uncertain ? { reserveUncertain: true } : {}),
  };
}

/** Keep `deposit` in `seen` when it is the highest the chain showed of the channel, and return the highest: a later read from an RPC behind it does not lower it. */
export function seeDeposit(seen: Map<string, bigint>, channelId: string, deposit: bigint): bigint {
  const highest = maxOf([deposit, seen.get(channelId) ?? 0n]);
  seen.set(channelId, highest);
  return highest;
}

/**
 * The optional cap on what one buyer wallet's channels may cost in total
 * (`BuyerPaymentConfig.maxTotalBudgetUsdc`). It is counted from the stored
 * channels, so it holds across sellers, replaced channels and restarts.
 *
 * A channel counts with its whole signed reserve until the chain shows it
 * closed in a finalized block, and with what it settled from then on. A newer
 * block can still be reorganized away. The stored status alone frees nothing: a
 * channel is also retired locally while still open on-chain, or on the seller's
 * word that it closed it.
 *
 * A channel of uncertain reserve (see `hasUncertainReserve`) allows no reserve
 * at all, not even its own, until it is closed for good: a top-up signed for it
 * can still land, or has and the RPC is behind, so no read bounds its cost.
 */
export class TotalBudget {
  /** channelId -> the last finalized reading of a retired channel. */
  private readonly _readings = new Map<string, ChainReading>();
  /** What is being signed and not stored yet. */
  private readonly _claims = new Set<{ readonly limit: Limit; readonly channelId: string; readonly amount: bigint }>();
  private _reader: BudgetChannelReader | null = null;

  constructor(
    private readonly _cap: bigint,
    private readonly _channels: () => StoredChannel[],
    /** Keep a deposit seen on-chain as the channel's highest reserve. */
    private readonly _storeDeposit: (row: StoredChannel, deposit: bigint) => Promise<unknown>,
    /** channelId -> the highest deposit the chain showed (see `seeDeposit`). Counted from the moment it is read, whether or not it could be stored. */
    private readonly _seen: Map<string, bigint>,
  ) {}

  setChannelReader(reader: BudgetChannelReader): void {
    this._reader = reader;
  }

  /**
   * Read how retired channels ended, all as of the finalized block and by its
   * own time. One that cannot be read keeps counting with its whole reserve.
   */
  async refresh(): Promise<void> {
    await this.storeSeen();
    if (!this._reader) return;
    await this._readEndings(this._reader, this._channels().filter((row) => row.status !== CHANNEL_STATUS.ACTIVE && this._finalCost(row) === undefined));
    // Again what could not be stored just now: the next step may need the chain.
    await this.storeSeen();
  }

  /** Store the deposits an earlier write failed to, or a restart forgets them. Needs no chain, so it goes before any check that does. */
  async storeSeen(): Promise<void> {
    for (const row of this._channels()) {
      await this._keepDeposit(row, 0n).catch((err: unknown) => {
        debugWarn(`[TotalBudget] Could not store what channel ${row.sessionId.slice(0, 18)}... holds: ${err instanceof Error ? err.message : err}`);
      });
    }
  }

  /** Count a deposit and store the highest one seen, also one that an earlier write failed to. */
  private async _keepDeposit(row: StoredChannel, deposit: bigint): Promise<void> {
    const highest = seeDeposit(this._seen, row.sessionId, deposit);
    if (highest > maxOf(reservesOf(row))) await this._storeDeposit(row, highest);
  }

  private async _readEndings(reader: BudgetChannelReader, unread: StoredChannel[]): Promise<void> {
    if (unread.length === 0) return;
    let block: Awaited<ReturnType<BudgetChannelReader['getFinalizedBlock']>>;
    try {
      block = await reader.getFinalizedBlock();
    } catch (err) {
      debugWarn(`[TotalBudget] Could not read how channels ended: ${err instanceof Error ? err.message : err}`);
      return;
    }
    for (const row of unread) {
      // Each on its own: one that cannot be read or stored must not hide what the next ones hold.
      try {
        // By its hash: another RPC can have a different block of that number.
        const state = classifyOnChainChannel(await reader.getSession(row.sessionId, block.hash));
        this._readings.set(row.sessionId, { state, readAtSec: block.timeSec });
        // At once: the latest block may not be readable, or come from an RPC behind this one.
        if (state.exists && this._finalCost(row) === undefined) await this._keepDeposit(row, state.channel.deposit);
      } catch (err) {
        debugWarn(`[TotalBudget] Could not read and store how channel ${row.sessionId.slice(0, 18)}... ended: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  /** Refresh when `amount` cannot be signed as spent on the channel: retired channels may have cost less than they count with. */
  async refreshIfShort(channelId: string | undefined, amount: bigint): Promise<void> {
    if (amount > this.room('spend', channelId)) await this.refresh();
  }

  /** The most `channelId` may reserve (see also `requireKnownReserves`), or have signed as spent, with every other channel counted. Never negative. */
  room(limit: Limit, channelId?: string, rows = this._channels()): bigint {
    const counted = new Map<string, bigint>();
    const count = (id: string, amount: bigint): void => {
      if (id !== channelId) counted.set(id, maxOf([counted.get(id) ?? 0n, amount]));
    };
    for (const row of rows) count(row.sessionId, this._costOf(row, limit));
    for (const claim of this._claims) if (claim.limit === limit) count(claim.channelId, claim.amount);
    const left = [...counted.values()].reduce((rest, amount) => rest - amount, this._cap);
    return left > 0n ? left : 0n;
  }

  /** Throws while a channel of uncertain reserve is not closed for good. */
  requireKnownReserves(rows = this._channels()): void {
    const uncertain = this._uncertainChannel(rows);
    if (!uncertain) return;
    throw buyerFault(
      `Channel ${uncertain.sessionId.slice(0, 18)}... was opened by an older version or paid from elsewhere, so what it can still cost is unknown. `
      + 'The total budget allows no new reserve until that channel is closed and the close is final on the chain. '
      + 'Close it with "antseed buyer channels close", or, when it is not active here or the seller does not answer, '
      + 'with "antseed buyer channels request-close" and then "withdraw" from the authorized wallet',
      'buyer-budget-too-low',
    );
  }

  /**
   * Count `amount` as the channel's new total from before it is signed until it
   * is stored or dropped, so that signatures made in parallel count each other.
   * Throws when it does not fit. An amount already stored as signed spend may
   * always be signed again.
   */
  claim(limit: Limit, channelId: string, amount: bigint): ReleaseClaim {
    const rows = this._channels();
    const resigned = limit === 'spend' && rows.some((row) => row.sessionId === channelId && amount <= BigInt(row.authMax || '0'));
    if (!resigned) this.requireRoom(limit, channelId, amount, rows);
    const claim = { limit, channelId, amount };
    this._claims.add(claim);
    return () => { this._claims.delete(claim); };
  }

  /** Throws when `amount` does not fit on the channel. Asked again after a claim: the chain may have shown since that another channel holds more. */
  requireRoom(limit: Limit, channelId: string, amount: bigint, rows = this._channels()): void {
    if (limit === 'reserve') this.requireKnownReserves(rows);
    const room = this.room(limit, channelId, rows);
    if (amount <= room) return;
    throw buyerFault(
      `Signing a ${limit} of ${amount} on channel ${channelId.slice(0, 18)}... would exceed the total budget of ${this._cap} USDC base units: ${room} left for it`,
      'buyer-budget-too-low',
    );
  }

  private _costOf(row: StoredChannel, limit: Limit): bigint {
    const final = this._finalCost(row);
    if (final !== undefined) return final;
    const spent = BigInt(row.authMax || '0');
    if (limit === 'spend') return spent;
    return maxOf([spent, ...reservesOf(row), this._seen.get(row.sessionId) ?? 0n]);
  }

  private _uncertainChannel(rows: StoredChannel[]): StoredChannel | undefined {
    return rows.find((row) => hasUncertainReserve(row) && this._finalCost(row) === undefined);
  }

  /** What a retired channel that can never move money again cost. One the chain never had is judged by the deadline its row has now. */
  private _finalCost(row: StoredChannel): bigint | undefined {
    const reading = row.status === CHANNEL_STATUS.ACTIVE ? undefined : this._readings.get(row.sessionId);
    const closure = reading && closureFromChain(row, reading);
    if (!closure) return undefined;
    return closure.status === CHANNEL_STATUS.GHOST ? 0n : closure.settledAmount;
  }
}

/** Whether more may have been reserved than the row says: it was stored without its highest reserve at first. */
function hasUncertainReserve(row: StoredChannel): boolean {
  return row.reserveUncertain === true || row.highestReserveAmount == null;
}

/** Every amount the row holds as reserved. */
function reservesOf(row: StoredChannel): bigint[] {
  return [row.highestReserveAmount, row.reserveMaxAmount, row.confirmedReserveAmount].map((amount) => BigInt(amount ?? '0'));
}

/** Whether a top-up was refused for the total budget: it does not fit, or the deposits it needs cannot be read. */
export function isBudgetRefusal(err: unknown): boolean {
  const code = faultCodeOf(err);
  return code === 'buyer-budget-too-low' || code === 'chain-rpc-unavailable';
}

export function maxOf(amounts: readonly bigint[]): bigint {
  return amounts.reduce((most, amount) => (amount > most ? amount : most), 0n);
}
