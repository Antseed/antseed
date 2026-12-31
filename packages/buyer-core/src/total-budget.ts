import { CHANNEL_STATUS, type StoredChannel } from './channel-store-types.js';
import { closureFromChain, type ChainReading } from './channel-reconcile.js';
import { classifyOnChainChannel } from './channel-session-state.js';
import type { ChannelsClient } from './channels-client.js';
import { debugWarn } from './debug.js';
import { buyerFault } from './errors.js';

type Limit = 'reserve' | 'spend';

/**
 * An amount counted for a channel from before it is signed. `commit` it once
 * what was signed is stored, `release` it when nothing signed for it was or
 * will be sent. Only the first of the two calls does something.
 */
export interface BudgetClaim {
  commit(): void;
  release(): void;
}

/** What stands in for a claim when nothing has to be counted. */
export const NO_CLAIM: BudgetClaim = { commit() {}, release() {} };

/**
 * `channel` as it is to be stored over `stored`: with the highest reserve and
 * the last deadline either of them knows of. The other reserve fields are what
 * can be replayed, and a replay of the opening lowers them on purpose.
 */
export function withHighestReserve(channel: StoredChannel, stored: StoredChannel | null): StoredChannel {
  let highest = 0n;
  for (const row of [channel, stored]) {
    for (const value of [row?.highestReserveAmount, row?.reserveMaxAmount, row?.confirmedReserveAmount]) {
      if (typeof value === 'string' && /^\d+$/.test(value) && BigInt(value) > highest) highest = BigInt(value);
    }
  }
  return {
    ...channel,
    deadline: stored && stored.deadline > channel.deadline ? stored.deadline : channel.deadline,
    ...(highest > 0n ? { highestReserveAmount: highest.toString() } : {}),
  };
}

/** `channel` with everything `stored` says of its reserve. */
export function withReserveOf(channel: StoredChannel, stored: StoredChannel): StoredChannel {
  return {
    ...channel,
    deadline: stored.deadline,
    reserveSalt: stored.reserveSalt,
    initialReserveAmount: stored.initialReserveAmount,
    reserveMaxAmount: stored.reserveMaxAmount,
    latestReserveAuthSig: stored.latestReserveAuthSig,
    latestReserveDeadline: stored.latestReserveDeadline,
    reserveAuthPending: stored.reserveAuthPending,
    confirmedReserveAmount: stored.confirmedReserveAmount,
    highestReserveAmount: stored.highestReserveAmount,
    channelsAddress: stored.channelsAddress,
    channelsChainId: stored.channelsChainId,
  };
}

/** Whether nothing stored says what was reserved for the channel, so that it counts with a whole reserve step. No channel reserves zero. */
export function hasUnknownReserve(row: StoredChannel): boolean {
  return [row.reserveMaxAmount, row.confirmedReserveAmount, row.highestReserveAmount].every((amount) => BigInt(amount ?? '0') === 0n);
}

/** The chain reads a total budget needs to see how a channel ended. */
export type BudgetChannelReader = Pick<ChannelsClient, 'getSession' | 'getFinalizedBlock'>;

/** One channel's claims: those still open, and the highest amount and number of those committed. */
type ChannelClaims = { readonly open: Set<{ readonly amount: bigint }>; committed: bigint; commits: number };

/**
 * The optional cap on what one buyer wallet's channels may cost in total
 * (`BuyerPaymentConfig.maxTotalBudgetUsdc`). It is counted from the stored
 * channels of one deployment, so it holds across sellers, replaced channels and
 * restarts.
 *
 * A channel counts with its whole signed reserve until the chain shows it
 * closed in a finalized block, and with what it settled from then on. A newer
 * block can still be reorganized away. The stored status alone frees nothing: a
 * channel is also retired locally while still open on-chain, or on the seller's
 * word that it closed it.
 *
 * Channels are told apart by their id in lower case: older releases could store
 * one channel in two rows, by two spellings of its id.
 */
export class TotalBudget {
  /** channelId -> what a channel that can never move money again cost. */
  private readonly _final = new Map<string, bigint>();
  private readonly _claims: Record<Limit, Map<string, ChannelClaims>> = { reserve: new Map(), spend: new Map() };
  private _reader: BudgetChannelReader | null = null;

  constructor(
    private readonly _cap: bigint,
    private readonly _channels: () => StoredChannel[],
    /** What a row stored without its reserve counts with. */
    private readonly _defaultReserve: bigint,
  ) {}

  setChannelReader(reader: BudgetChannelReader): void {
    this._reader = reader;
  }

  /**
   * Read how retired channels ended, all as of the finalized block and by its
   * own time. One that cannot be read keeps counting with its whole reserve.
   */
  async refresh(): Promise<void> {
    if (!this._reader) return;
    const read = new Map<string, { reading: ChainReading; commits: number }>();
    try {
      let block: Awaited<ReturnType<BudgetChannelReader['getFinalizedBlock']>> | undefined;
      for (const [channelId, rows] of this._rows()) {
        if (isActive(rows) || this._final.has(channelId)) continue;
        const commits = this._claims.reserve.get(channelId)?.commits ?? 0;
        block ??= await this._reader.getFinalizedBlock();
        const state = classifyOnChainChannel(await this._reader.getSession(channelId, block.number));
        read.set(channelId, { reading: { state, readAtSec: block.timeSec }, commits });
      }
    } catch (err) {
      debugWarn(`[TotalBudget] Could not read how channels ended: ${err instanceof Error ? err.message : err}`);
    }
    if (read.size === 0) return;
    const stored = this._rows();
    for (const [channelId, { reading, commits }] of read) {
      // Signed for again, now or during the read: what was read does not end it.
      const rows = stored.get(channelId) ?? [];
      const claims = this._claims.reserve.get(channelId);
      if (isActive(rows) || claims?.open.size || (claims?.commits ?? 0) !== commits) continue;
      const { state } = reading;
      if (state.exists && rows.some((row) => row.buyerEvmAddr.toLowerCase() !== state.channel.buyer.toLowerCase())) continue;
      const closures = rows.map((row) => closureFromChain(row, reading));
      const closure = closures[0];
      if (!closure || closures.includes(null)) continue;
      this._final.set(channelId, closure.status === CHANNEL_STATUS.GHOST ? 0n : closure.settledAmount);
    }
  }

  /** Refresh when `amount` cannot be signed as spent on the channel: retired channels may have cost less than they count with. */
  async refreshIfShort(channelId: string | undefined, amount: bigint): Promise<void> {
    if (amount > this.room('spend', channelId)) await this.refresh();
  }

  /** The most `channelId` may reserve, or have signed as spent, with every other channel counted. Never negative. */
  room(limit: Limit, channelId?: string): bigint {
    const left = this._cap - this._countedExcept(limit, channelId);
    return left > 0n ? left : 0n;
  }

  /**
   * Count `amount` as the channel's new total, before it is signed, so that
   * signatures made in parallel count each other. Throws when it does not fit.
   * An amount already stored as signed spend may always be signed again.
   */
  claim(limit: Limit, id: string, amount: bigint): BudgetClaim {
    const channelId = id.toLowerCase();
    if (limit === 'spend' && this._rows().get(channelId)?.some((row) => amount <= BigInt(row.authMax || '0'))) return NO_CLAIM;
    const room = this.room(limit, channelId);
    if (amount > room) {
      throw buyerFault(
        `Signing a ${limit} of ${amount} on channel ${channelId.slice(0, 18)}... would exceed the total budget of ${this._cap} USDC base units: ${room} left for it`,
        'buyer-budget-too-low',
      );
    }
    const claims = this._claims[limit].get(channelId) ?? { open: new Set(), committed: 0n, commits: 0 };
    this._claims[limit].set(channelId, claims);
    const claim = { amount };
    claims.open.add(claim);
    return {
      commit: () => {
        if (!claims.open.delete(claim)) return;
        claims.commits += 1;
        if (amount > claims.committed) claims.committed = amount;
        // Signed for again, so it can move money again until the chain is read anew.
        if (limit === 'reserve') this._final.delete(channelId);
      },
      release: () => { claims.open.delete(claim); },
    };
  }

  /** The stored rows of each channel, by its id in lower case. */
  private _rows(): Map<string, StoredChannel[]> {
    const rows = new Map<string, StoredChannel[]>();
    for (const row of this._channels()) {
      const channelId = row.sessionId.toLowerCase();
      rows.set(channelId, [...rows.get(channelId) ?? [], row]);
    }
    return rows;
  }

  private _countedExcept(limit: Limit, exceptChannelId: string | undefined): bigint {
    const rows = this._rows();
    let total = 0n;
    for (const channelId of new Set([...rows.keys(), ...this._claims[limit].keys()])) {
      if (channelId !== exceptChannelId?.toLowerCase()) total += this._counted(limit, channelId, rows.get(channelId) ?? []);
    }
    return total;
  }

  private _counted(limit: Limit, channelId: string, rows: StoredChannel[]): bigint {
    const final = this._final.get(channelId);
    if (final !== undefined && !isActive(rows) && !this._claims.reserve.get(channelId)?.open.size) return final;
    const claims = this._claims[limit].get(channelId);
    const amounts = [claims?.committed ?? 0n, ...[...claims?.open ?? []].map((claim) => claim.amount)];
    for (const row of rows) {
      amounts.push(BigInt(row.authMax || '0'));
      if (limit === 'reserve') {
        amounts.push(hasUnknownReserve(row) ? this._defaultReserve : 0n);
        amounts.push(BigInt(row.reserveMaxAmount ?? '0'), BigInt(row.confirmedReserveAmount ?? '0'), BigInt(row.highestReserveAmount ?? '0'));
      }
    }
    return amounts.reduce((most, amount) => (amount > most ? amount : most));
  }
}

const isActive = (rows: readonly StoredChannel[]): boolean => rows.some((row) => row.status === CHANNEL_STATUS.ACTIVE);
