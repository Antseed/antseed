import { CHANNEL_ROLE, type BuyerChannelStore, type StoredChannel } from './channel-store-types.js';

/** The settlement deployment a buyer signs for, as its channels store it. */
export type ChannelsDeployment = Required<Pick<StoredChannel, 'channelsAddress' | 'channelsChainId'>>;

/**
 * Whether the channel is, or may be, on this deployment. The chain read here
 * says nothing about one of another contract or chain, and nothing is signed
 * for it. A channel stored before the deployment was recorded may be on this
 * one, so it is taken as such.
 */
export function mayBeOnDeployment(row: StoredChannel, deployment: ChannelsDeployment): boolean {
  return (row.channelsAddress ?? deployment.channelsAddress)?.toLowerCase() === deployment.channelsAddress?.toLowerCase()
    && (row.channelsChainId ?? deployment.channelsChainId) === deployment.channelsChainId;
}

/**
 * The buyer's newest active paid channel with this seller on this deployment.
 * One left on another deployment stays stored as it is, and is found again when
 * the buyer is back there.
 */
export function activeChannelOnDeployment(
  store: Pick<BuyerChannelStore, 'getActiveChannelByPeerAndBuyer' | 'getActiveChannelsByBuyer'>,
  peerId: string,
  buyerEvmAddr: string,
  deployment: ChannelsDeployment,
): StoredChannel | null {
  const newest = store.getActiveChannelByPeerAndBuyer(peerId, CHANNEL_ROLE.BUYER, buyerEvmAddr);
  if (!newest || mayBeOnDeployment(newest, deployment)) return newest;
  return store.getActiveChannelsByBuyer(CHANNEL_ROLE.BUYER, buyerEvmAddr)
    .filter((row) => row.peerId === peerId && mayBeOnDeployment(row, deployment))
    .reduce<StoredChannel | null>((latest, row) => (latest && latest.createdAt >= row.createdAt ? latest : row), null);
}
