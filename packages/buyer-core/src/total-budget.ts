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
export type BudgetChannelReader = Pick<ChannelsClient, 'getSession' | 'getSessionWithBlockTime'>;

/**
 * Read `row`'s channel for `closureFromChain`. That the chain does not know it
 * counts only as of a block past its last deadline, by that block's own time:
 * the contract checks no other clock, and this machine's may run ahead.
 */
async function readForClosure(reader: BudgetChannelReader, row: StoredChannel): Promise<ChainReading> {
  const latest: ChainReading = { state: classifyOnChainChannel(await reader.getSession(row.sessionId)), readAtSec: 0 };
  // Known to the chain, or not to be given up at any time.
  if (latest.state.exists || !closureFromChain(row, { ...latest, readAtSec: Infinity })) return latest;
  const { channel, blockTimeSec } = await reader.getSessionWithBlockTime(row.sessionId);
  return { state: classifyOnChainChannel(channel), readAtSec: blockTimeSec };
}

/** One channel's claims: those still open, and the highest amount and number of those committed. */
type ChannelClaims = { readonly open: Set<{ readonly amount: bigint }>; committed: bigint; commits: number };

/**
 * The optional cap on what one buyer wallet's channels may cost in total
 * (`BuyerPaymentConfig.maxTotalBudgetUsdc`). It is counted from the stored
 * channels of one deployment, so it holds across sellers, replaced channels and
 * restarts.
 *
 * A channel counts with its whole signed reserve until the chain shows it
 * closed, and with what it settled from then on. The stored status alone frees
 * nothing: a channel is also retired locally while still open on-chain, or on
 * the seller's word that it closed it.
 */
export class TotalBudget {
  /** channelId -> what a channel that can never move money again cost. */
  private readonly _final = new Map<string, bigint>();
  private readonly _claims: Record<Limit, Map<string, ChannelClaims>> = { reserve: new Map(), spend: new Map() };
  private _reader: BudgetChannelReader | null = null;

  constructor(
    private readonly _cap: bigint,
    private readonly _channels: () => StoredChannel[],
    private readonly _channel: (channelId: string) => StoredChannel | null,
    /** What a row stored without its reserve counts with. */
    private readonly _defaultReserve: bigint,
  ) {}

  setChannelReader(reader: BudgetChannelReader): void {
    this._reader = reader;
  }

  /** Read how retired channels ended. One that cannot be read keeps counting with its whole reserve. */
  async refresh(): Promise<void> {
    if (!this._reader) return;
    for (const channel of this._channels()) {
      const { sessionId, status } = channel;
      if (status === CHANNEL_STATUS.ACTIVE || this._final.has(sessionId)) continue;
      const commits = this._claims.reserve.get(sessionId)?.commits ?? 0;
      try {
        const reading = await readForClosure(this._reader, channel);
        // Signed for again, now or during the read: what was read does not end it.
        const row = this._channel(sessionId);
        const claims = this._claims.reserve.get(sessionId);
        if (!row || row.status === CHANNEL_STATUS.ACTIVE || claims?.open.size || (claims?.commits ?? 0) !== commits) continue;
        const closure = closureFromChain(row, reading);
        if (!closure || (reading.state.exists && reading.state.channel.buyer.toLowerCase() !== row.buyerEvmAddr.toLowerCase())) continue;
        this._final.set(sessionId, closure.status === CHANNEL_STATUS.GHOST ? 0n : closure.settledAmount);
      } catch (err) {
        debugWarn(`[TotalBudget] Could not read channel ${sessionId.slice(0, 18)}...: ${err instanceof Error ? err.message : err}`);
        return;
      }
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
  claim(limit: Limit, channelId: string, amount: bigint): BudgetClaim {
    if (limit === 'spend' && amount <= BigInt(this._channel(channelId)?.authMax || '0')) return NO_CLAIM;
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

  private _countedExcept(limit: Limit, exceptChannelId: string | undefined): bigint {
    const rows = new Map(this._channels().map((row) => [row.sessionId, row]));
    let total = 0n;
    for (const channelId of new Set([...rows.keys(), ...this._claims[limit].keys()])) {
      if (channelId !== exceptChannelId) total += this._counted(limit, channelId, rows.get(channelId) ?? null);
    }
    return total;
  }

  private _counted(limit: Limit, channelId: string, row: StoredChannel | null): bigint {
    const final = this._final.get(channelId);
    if (final !== undefined && row?.status !== CHANNEL_STATUS.ACTIVE && !this._claims.reserve.get(channelId)?.open.size) return final;
    const claims = this._claims[limit].get(channelId);
    const amounts = [claims?.committed ?? 0n, ...[...claims?.open ?? []].map((claim) => claim.amount)];
    if (row) {
      amounts.push(BigInt(row.authMax || '0'));
      if (limit === 'reserve') {
        amounts.push(hasUnknownReserve(row) ? this._defaultReserve : 0n);
        amounts.push(BigInt(row.reserveMaxAmount ?? '0'), BigInt(row.confirmedReserveAmount ?? '0'), BigInt(row.highestReserveAmount ?? '0'));
      }
    }
    return amounts.reduce((most, amount) => (amount > most ? amount : most));
  }
}
