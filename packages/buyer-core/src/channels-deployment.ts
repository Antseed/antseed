import { CHANNEL_ROLE, CHANNEL_STATUS, type BuyerChannelStore, type StoredChannel } from './channel-store-types.js';
import { buyerFault } from './errors.js';

/** The settlement deployment a buyer signs for, as its channels store it. */
export type ChannelsDeployment = Required<Pick<StoredChannel, 'channelsAddress' | 'channelsChainId'>>;

/**
 * Whether the channel is, or may be, on this deployment, so that it is counted.
 * The chain read here says nothing about one of another contract or chain. A
 * channel stored before the deployment was recorded may be on this one.
 */
export function mayBeOnDeployment(row: StoredChannel, deployment: ChannelsDeployment): boolean {
  return (row.channelsAddress ?? deployment.channelsAddress)?.toLowerCase() === deployment.channelsAddress?.toLowerCase()
    && (row.channelsChainId ?? deployment.channelsChainId) === deployment.channelsChainId;
}

/** Whether the channel is recorded as one of this deployment. Only such a channel is signed for. */
export function isOnDeployment(row: StoredChannel, deployment: ChannelsDeployment): boolean {
  return row.channelsAddress != null && row.channelsChainId != null && mayBeOnDeployment(row, deployment);
}

/**
 * The buyer's newest active paid channel with this seller recorded on this
 * deployment. Any other stays stored as it is, and one left on another
 * deployment is found again when the buyer is back there.
 */
export function activeChannelOnDeployment(
  store: Pick<BuyerChannelStore, 'getActiveChannelByPeerAndBuyer' | 'getActiveChannelsByBuyer'>,
  peerId: string,
  buyerEvmAddr: string,
  deployment: ChannelsDeployment,
): StoredChannel | null {
  const newest = store.getActiveChannelByPeerAndBuyer(peerId, CHANNEL_ROLE.BUYER, buyerEvmAddr);
  if (!newest || isOnDeployment(newest, deployment)) return newest;
  return currentChannelOnDeployment(
    store.getActiveChannelsByBuyer(CHANNEL_ROLE.BUYER, buyerEvmAddr)
      .filter((row) => row.peerId === peerId && isOnDeployment(row, deployment)),
    deployment,
  );
}

/**
 * Which of one seller's channels to show or treat as its current one here:
 * active before ended, recorded on this deployment before one that only may be
 * on it, then the newest. Null when all are on another deployment.
 */
export function currentChannelOnDeployment(rows: readonly StoredChannel[], deployment: ChannelsDeployment): StoredChannel | null {
  const rank = (row: StoredChannel): number => (row.status === CHANNEL_STATUS.ACTIVE ? 2 : 0) + (isOnDeployment(row, deployment) ? 1 : 0);
  return rows.filter((row) => mayBeOnDeployment(row, deployment)).reduce<StoredChannel | null>((best, row) => {
    const ahead = best ? rank(row) - rank(best) || row.createdAt - best.createdAt : 1;
    return ahead > 0 ? row : best;
  }, null);
}

/**
 * For a store: whether `channel` may be written over the `stored` row of its
 * id. One recorded on a deployment is only ever written for that deployment:
 * the same id can name a channel on each, and the other one's would be lost.
 */
export function mayReplaceStored(stored: StoredChannel | null | undefined, channel: StoredChannel): boolean {
  return stored?.channelsChainId == null
    || (channel.channelsChainId === stored.channelsChainId
      && channel.channelsAddress?.toLowerCase() === stored.channelsAddress?.toLowerCase());
}

/** What a store throws, with nothing written, when `mayReplaceStored` says no. */
export function storedOnOtherDeployment(channelId: string): Error {
  return buyerFault(
    `Channel ${channelId.slice(0, 18)}... is stored as one of another Channels contract or chain`,
    'buyer-session-state',
  );
}
