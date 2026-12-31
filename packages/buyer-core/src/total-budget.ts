import { closureFromChain, type ChainReading } from './channel-reconcile.js';
import { classifyOnChainChannel } from './channel-session-state.js';
import { CHANNEL_STATUS, type StoredChannel } from './channel-store-types.js';
import type { ChannelsClient } from './channels-client.js';
import { debugWarn } from './debug.js';
import { buyerFault } from './errors.js';

type Limit = 'reserve' | 'spend';

/** The chain reads a total budget needs to see how a channel ended. */
export type BudgetChannelReader = Pick<ChannelsClient, 'getSession' | 'getFinalizedBlock'>;

/** Gives back what was claimed. Calling it again does nothing. */
export type ReleaseClaim = () => void;

/**
 * `channel` as it is to be stored over `stored`: with the highest reserve and
 * the last deadline either of them knows of. The other reserve fields are what
 * can be replayed, and a replay of the opening lowers them on purpose.
 */
export function withHighestReserve(channel: StoredChannel, stored: StoredChannel | null): StoredChannel {
  const highest = maxOf([channel, stored].flatMap((row) => (row ? reservesOf(row) : [])));
  return {
    ...channel,
    deadline: Math.max(channel.deadline, stored?.deadline ?? 0),
    ...(highest > 0n ? { highestReserveAmount: highest.toString() } : {}),
  };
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
 */
export class TotalBudget {
  /** channelId -> the last finalized reading of a retired channel. */
  private readonly _readings = new Map<string, ChainReading>();
  /** What is being signed and not stored yet. */
  private readonly _claims = new Set<{ readonly limit: Limit; readonly channelId: string; readonly amount: bigint }>();
  private _reader: BudgetChannelReader | null = null;
  /** Set once closed: runs when nothing is being signed any more. */
  private _onIdle: (() => void) | null = null;

  constructor(
    private readonly _cap: bigint,
    private readonly _channels: () => StoredChannel[],
    /** What a row stored without its reserve counts with. */
    private readonly _defaultReserve: bigint,
  ) {}

  setChannelReader(reader: BudgetChannelReader): void {
    this._reader = reader;
  }

  /** Refuse every further claim, and call `onIdle` once those under way are released. */
  close(onIdle: () => void): void {
    this._onIdle = onIdle;
    if (this._claims.size === 0) onIdle();
  }

  /**
   * Read how retired channels ended, all as of the finalized block and by its
   * own time. One that cannot be read keeps counting with its whole reserve.
   */
  async refresh(): Promise<void> {
    const unread = this._channels().filter((row) => row.status !== CHANNEL_STATUS.ACTIVE && this._finalCost(row) === undefined);
    if (!this._reader || unread.length === 0) return;
    try {
      const block = await this._reader.getFinalizedBlock();
      for (const row of unread) {
        const state = classifyOnChainChannel(await this._reader.getSession(row.sessionId, block.number));
        this._readings.set(row.sessionId, { state, readAtSec: block.timeSec });
      }
    } catch (err) {
      debugWarn(`[TotalBudget] Could not read how channels ended: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Refresh when `amount` cannot be signed as spent on the channel: retired channels may have cost less than they count with. */
  async refreshIfShort(channelId: string | undefined, amount: bigint): Promise<void> {
    if (amount > this.room('spend', channelId)) await this.refresh();
  }

  /** The most `channelId` may reserve, or have signed as spent, with every other channel counted. Never negative. */
  room(limit: Limit, channelId?: string): bigint {
    const counted = new Map<string, bigint>();
    const count = (id: string, amount: bigint): void => {
      if (id !== channelId) counted.set(id, maxOf([counted.get(id) ?? 0n, amount]));
    };
    for (const row of this._channels()) count(row.sessionId, this._costOf(row, limit));
    for (const claim of this._claims) if (claim.limit === limit) count(claim.channelId, claim.amount);
    const left = [...counted.values()].reduce((rest, amount) => rest - amount, this._cap);
    return left > 0n ? left : 0n;
  }

  /**
   * Count `amount` as the channel's new total from before it is signed until it
   * is stored or dropped, so that signatures made in parallel count each other.
   * Throws when it does not fit. An amount already stored as signed spend may
   * always be signed again.
   */
  claim(limit: Limit, channelId: string, amount: bigint): ReleaseClaim {
    if (this._onIdle) throw buyerFault('This buyer is closed and signs no more payments', 'buyer-session-state');
    const resigned = limit === 'spend' && this._channels().some((row) => row.sessionId === channelId && amount <= BigInt(row.authMax || '0'));
    const room = this.room(limit, channelId);
    if (!resigned && amount > room) {
      throw buyerFault(
        `Signing a ${limit} of ${amount} on channel ${channelId.slice(0, 18)}... would exceed the total budget of ${this._cap} USDC base units: ${room} left for it`,
        'buyer-budget-too-low',
      );
    }
    const claim = { limit, channelId, amount };
    this._claims.add(claim);
    return () => {
      this._claims.delete(claim);
      if (this._claims.size === 0) this._onIdle?.();
    };
  }

  private _costOf(row: StoredChannel, limit: Limit): bigint {
    const final = this._finalCost(row);
    if (final !== undefined) return final;
    const spent = BigInt(row.authMax || '0');
    if (limit === 'spend') return spent;
    // No channel reserves zero: a row without an amount does not say what was reserved.
    return maxOf([spent, maxOf(reservesOf(row)) || this._defaultReserve]);
  }

  /** What a retired channel that can never move money again cost. One the chain never had is judged by the deadline its row has now. */
  private _finalCost(row: StoredChannel): bigint | undefined {
    const reading = row.status === CHANNEL_STATUS.ACTIVE ? undefined : this._readings.get(row.sessionId);
    const closure = reading && closureFromChain(row, reading);
    if (!closure) return undefined;
    return closure.status === CHANNEL_STATUS.GHOST ? 0n : closure.settledAmount;
  }
}

/** Every amount the row holds as reserved. */
function reservesOf(row: StoredChannel): bigint[] {
  return [row.highestReserveAmount, row.reserveMaxAmount, row.confirmedReserveAmount].map((amount) => BigInt(amount ?? '0'));
}

function maxOf(amounts: readonly bigint[]): bigint {
  return amounts.reduce((most, amount) => (amount > most ? amount : most), 0n);
}
