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
  /** The channel this one was opened to replace, which holds its reserve until the seller takes this one's; zeros for none. */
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
  /** One-off channels only: requestId of the single request this channel pays for. */
  oneOffRequestId?: string | null;
  /**
   * One-off video channels only: the accepted, not yet delivered job this
   * channel pays for (JSON), so a restarted buyer can still sign its delivery.
   */
  oneOffVideoJob?: string | null;
  /**
   * Buyer side, session channels: what a restarted buyer must know beyond the
   * signed amount (JSON). `verifiedCost` is the cost verified on the channel,
   * and `cumulative` the signed amount it was stored with. `refused` marks a
   * channel on which the buyer refused images, so it signs only verified cost
   * there. `due` lists a colony pool's verified worker answers whose cost is
   * not yet credited to their workers. Null when verified cost equals the
   * signed amount and nothing else is to remember, and on ordinary channels
   * stored by older versions.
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
  /**
   * The channel with this ID, in any status, however its hex digits are cased; the exact spelling wins. Without it,
   * a channel that is not the active one is found only under its stored spelling.
   */
  getChannelIgnoringCase?(sessionId: string): StoredChannel | null;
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
   * without an asynchronous durability boundary may omit this method. Reads may
   * show the authorization before it is durable: the payment manager sends it
   * only once this resolves. When this rejects, reads show what was stored before,
   * or a later write to the same channel.
   *
   * `approve`, when given, says whether the authorization may still be used. A
   * store that returns a promise calls it once, as the last step before the
   * write can become durable, and writes nothing when it says no: a crash must
   * not bring back an authorization that was dropped while it was written. When
   * it gives a channel, the store writes that one in the same step instead, and
   * leaves the service totals as they are: a crash must not lose the refusal
   * either. The payment manager then puts right what reads show. A store that is
   * done when this returns can leave it out.
   */
  commitAuthorization?(
    channel: StoredChannel,
    services?: readonly SpendingAuthServiceMetadata[],
    approve?: () => boolean | StoredChannel,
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
