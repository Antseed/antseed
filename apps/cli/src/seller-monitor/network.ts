import { loadConfig } from '../config/loader.js'
import type { PeerInfo } from '@antseed/node'
import type { AntseedConfig } from '../config/types.js'
import { discoverNetwork, loadBuyerSnapshot, lookupPeer, type NetworkSnapshot } from '../discovery/network-snapshot.js'
import { peerKey } from './market.js'

/** One seller as the buyer's `GET /_antseed/peers` lists it (or a discovered PeerInfo in the same shape). */
export type PeerRow = Record<string, unknown>

export interface NetworkLoad {
  rows: PeerRow[]
  source: string
}

/** How long a network snapshot is reused before a background refresh. */
export const NETWORK_SNAPSHOT_TTL_MS = 15 * 60_000

export interface SellerNetworkReads {
  buyerSnapshot: (dataDir: string) => Promise<NetworkSnapshot | null>
  discover: (config: AntseedConfig, options: { rpcSource: string; includePeerId?: string }) => Promise<NetworkSnapshot>
  lookup: (config: AntseedConfig, peerId: string, options: { rpcSource: string }) => Promise<PeerInfo | null>
}

const DEFAULT_READS: SellerNetworkReads = { buyerSnapshot: loadBuyerSnapshot, discover: discoverNetwork, lookup: lookupPeer }

/**
 * Seller-only mode has no buyer to ask: use a buyer daemon on the same data
 * directory (no chain reads at all), else one discovery pass with a
 * short-lived buyer node, the same one `antseed network browse` runs. Either
 * can miss this seller (`peerId`), so it is also looked up directly: within
 * the pass, or on its own when the buyer's list lacks it.
 */
export async function loadSellerOnlyNetwork(options: { dataDir: string; configPath: string; peerId: string | null }, reads: SellerNetworkReads = DEFAULT_READS): Promise<NetworkLoad> {
  const { peerId } = options
  const buyer = await reads.buyerSnapshot(options.dataDir)
  let snapshot: NetworkSnapshot
  if (!buyer) {
    snapshot = await reads.discover(await loadConfig(options.configPath), { rpcSource: 'seller-network', ...(peerId ? { includePeerId: peerId } : {}) })
  } else if (peerId && !buyer.peers.some((peer) => peerKey(peer.peerId) === peerKey(peerId))) {
    const me = await reads.lookup(await loadConfig(options.configPath), peerId, { rpcSource: 'seller-network' }).catch(() => null)
    snapshot = me ? { ...buyer, peers: [me, ...buyer.peers] } : buyer
  } else {
    snapshot = buyer
  }
  return { rows: JSON.parse(JSON.stringify(snapshot.peers)) as PeerRow[], source: snapshot.sourceLabel }
}
