/**
 * Channel bookkeeping types shared between the sqlite ChannelStore in
 * @antseed/node and browser implementations. Moved from
 * packages/node/src/payments/channel-store.ts.
 */

import type { SpendingAuthMetadata, SpendingAuthServiceMetadata } from '@antseed/protocol/signatures';

export const CHANNEL_STATUS = {
  ACTIVE: 'active',
  SETTLED: 'settled',
  TIMEOUT: 'timeout',
  GHOST: 'ghost',
} as const;

export const CHANNEL_KIND = {
  PAID: 'paid',
  FREE: 'free',
  /** Pays for exactly one request (a video) and is closed once that request is paid or abandoned. */
  ONE_OFF: 'one_off',
} as const;

export const CHANNEL_ROLE = {
  BUYER: 'buyer',
  SELLER: 'seller',
} as const;

export type ChannelStatus = typeof CHANNEL_STATUS[keyof typeof CHANNEL_STATUS];
export type ChannelKind = typeof CHANNEL_KIND[keyof typeof CHANNEL_KIND];
export type ChannelRole = typeof CHANNEL_ROLE[keyof typeof CHANNEL_ROLE];

export interface StoredChannel {
  sessionId: string;
  peerId: string;
  role: ChannelRole;
  channelKind?: ChannelKind;
  sellerEvmAddr: string;
  buyerEvmAddr: string;
  nonce: number;
  authMax: string;          // bigint stored as string
  deadline: number;
  previousSessionId: string;
  previousConsumption: string; // bigint as string
  tokensDelivered: string;    // bigint as string
  requestCount: number;
  reservedAt: number;
  settledAt: number | null;
  settledAmount: string | null; // bigint as string
  status: ChannelStatus;
  latestBuyerSig: string | null;
  latestSpendingAuthSig: string | null;
  latestMetadata: string | null;       // hex-encoded
  /** Browser recovery context for replaying the original ReserveAuth. */
  reserveSalt?: string | null;
  /** Initial reserve ceiling, before any top-ups. */
  initialReserveAmount?: string | null;
  /** Latest signed reserve ceiling, including top-ups. */
  reserveMaxAmount?: string | null;
  /** Latest ReserveAuth signature, retained for idempotent replay. */
  latestReserveAuthSig?: string | null;
  /** Deadline covered by latestReserveAuthSig. */
  latestReserveDeadline?: number | null;
  /** True until the initial reserve is acknowledged or a top-up is observed on-chain. */
  reserveAuthPending?: boolean;
  /** Last reserve ceiling acknowledged initially or observed on-chain. */
  confirmedReserveAmount?: string | null;
  /**
   * Buyer side: the highest reserve ever signed or confirmed for the channel,
   * or seen on-chain. A replay of the opening lowers `reserveMaxAmount` while
   * a higher top-up it signed can still land.
   */
  highestReserveAmount?: string | null;
  /**
   * Buyer side: `highestReserveAmount` misses what was reserved before it was
   * kept (an older version, or a payment signed elsewhere), so a total budget
   * allows no new reserve until the channel is closed for good.
   */
  reserveUncertain?: boolean;
  /**
   * Buyer side, with a total budget: the reserve fields before the latest
   * ReserveAuth, from when that one is stored until it is known whether it was
   * sent. Left behind by a crash in between.
   */
  replacedReserve?: Pick<StoredChannel,
    | 'deadline' | 'latestBuyerSig' | 'reserveSalt' | 'initialReserveAmount' | 'reserveMaxAmount' | 'latestReserveAuthSig'
    | 'latestReserveDeadline' | 'reserveAuthPending' | 'confirmedReserveAmount' | 'highestReserveAmount'> | null;
  /**
   * Buyer side, with a total budget: a reserve that was given up for the one in
   * `replacedReserve` but may have been sent, and the last deadline it was signed
   * with. Not in `highestReserveAmount`: it counts only while it can still land.
   */
  unsentReserve?: { amount: string; deadline: number } | null;
  /**
   * Buyer side, with a total budget: what the closed channel cost, as of a
   * finalized block, so that a restart need not read it again. Holds only for
   * the chain and Channels contract it was read from.
   */
  finalCost?: { deployment: string; settledAmount: string } | null;
  /** One-off channels only: requestId of the single request this channel pays for. */
  oneOffRequestId?: string | null;
  /**
   * One-off video channels only: the accepted, not yet delivered job this
   * channel pays for (JSON), so a restarted buyer can still sign its delivery.
   */
  oneOffVideoJob?: string | null;
  /**
   * Buyer side, colony pools: verified worker answers counted on this channel
   * whose cost is not yet credited to their workers, with the verified cost
   * they were counted against and the amount the SpendingAuth signed (JSON).
   * Written with each SpendingAuth on a pool's channel, so a restarted buyer
   * still credits them and uses the headroom it had signed ahead.
   */
  workerCreditDue?: string | null;
  /** Seller side: the AntseedChannels contract the channel was reserved on. */
  channelsAddress?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface StoredChannelServiceTotal {
  sessionId: string;
  serviceId: string;
  cumulativeAmount: string; // bigint as string
  cumulativeInputTokens: string; // bigint as string
  cumulativeCachedInputTokens: string; // bigint as string
  cumulativeOutputTokens: string; // bigint as string
  cumulativeRequestCount: string; // bigint as string
  /** bigint as string; optional — rows/callers predating migration 005 default to '0'. */
  cumulativeOutputImages?: string;
  /** bigint as string; optional — rows/callers predating migration 006 default to '0'. */
  cumulativeVideoGenerations?: string;
  /** bigint as string; optional — rows/callers predating migration 006 default to '0'. */
  cumulativeVideoSeconds?: string;
  /** bigint as string; optional — rows/callers predating migration 007 default to '0'. */
  cumulativeInputCharacters?: string;
  updatedAt: number;
}

/**
 * The store surface the buyer machinery uses. @antseed/node's sqlite
 * ChannelStore implements it; other environments can supply their own
 * backing store.
 */
export interface BuyerChannelStore {
  upsertChannel(channel: StoredChannel): void;
  getChannel(sessionId: string): StoredChannel | null;
  getActiveChannelByPeerAndBuyer(
    peerId: string,
    role: ChannelRole,
    buyerEvmAddr: string,
    channelKind?: ChannelKind,
  ): StoredChannel | null;
  getLatestChannelByPeerAndBuyer(
    peerId: string,
    role: ChannelRole,
    buyerEvmAddr: string,
    channelKind?: ChannelKind,
  ): StoredChannel | null;
  getActiveChannelsByBuyer(
    role: ChannelRole,
    buyerEvmAddr: string,
    channelKind?: ChannelKind,
  ): StoredChannel[];
  /**
   * Called once for each payment manager that opens on this store. `capped`,
   * under a total budget, takes the data for this store alone; otherwise it is
   * shared with other uncapped buyers. Held until the store closes. Throws when
   * another store on the same data holds what this one may not share. A store
   * must have it when other processes can open its data. A program that embeds
   * one with a file lock must not open the lock's file itself (see node's
   * `ChannelStore.lockForBuyer`).
   */
  lockForBuyer?(capped: boolean): void;
  /**
   * Every paid and one-off channel of this buyer, in any status. Needed only
   * for a total budget (`BuyerPaymentConfig.maxTotalBudgetUsdc`). Like every
   * lookup by `buyerEvmAddr`, it must match the address in any casing: a
   * channel it leaves out is not counted.
   */
  getBuyerPaymentChannels?(buyerEvmAddr: string): StoredChannel[];
  /** The one-off channel opened for this request, in any status. */
  getOneOffChannelByRequest(peerId: string, role: ChannelRole, requestId: string): StoredChannel | null;
  updateChannelStatus(sessionId: string, status: ChannelStatus, settledAmount?: string): void;
  replaceMetadataServiceTotals(
    sessionId: string,
    services?: readonly SpendingAuthServiceMetadata[],
  ): void;
  getChannelMetadata(channel: StoredChannel): SpendingAuthMetadata;
  /**
   * Atomically persist a signed authorization and its service totals. Stores
   * without an asynchronous durability boundary may omit this method.
   */
  commitAuthorization?(
    channel: StoredChannel,
    services?: readonly SpendingAuthServiceMetadata[],
  ): void | Promise<void>;
  /**
   * Durability barrier, awaited after a signed authorization is persisted and
   * BEFORE it is transmitted to the seller. A durable store (e.g. IndexedDB
   * behind a synchronous cache) must not resolve until the preceding writes
   * are committed, so a crash after transmission can never lose a signature
   * the seller already holds. Synchronous stores may return immediately.
   */
  flush?(): void | Promise<void>;
  /** Release backing resources after all writes have completed. */
  close?(): void | Promise<void>;
}
