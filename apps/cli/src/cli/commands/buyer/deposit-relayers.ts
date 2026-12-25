import { peerRelaysSweeps, peerRelaysTransfers } from '@antseed/node'
import type { AntseedNode } from '@antseed/node'

/** How many relayers a buyer connects to at once for a deposit sweep. */
export const MAX_RELAYERS_TO_CONNECT = 4

/**
 * Discover peers that relay deposit sweeps (`transfers`: relayed transfers) and connect to a few of
 * them, best effort; returns how many such peers were found.
 */
export async function connectDepositRelayers(node: AntseedNode, options: { transfers?: boolean } = {}): Promise<number> {
  const relayers = (await node.discoverPeers()).filter(options.transfers ? peerRelaysTransfers : peerRelaysSweeps)
  await Promise.allSettled(relayers.slice(0, MAX_RELAYERS_TO_CONNECT).map((peer) => node.connectToPeer(peer)))
  return relayers.length
}
