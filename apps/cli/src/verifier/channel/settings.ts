import { join } from 'node:path'
import {
  isPrivateDiscoveryNetwork, mergeBootstrapNodes, OFFICIAL_BOOTSTRAP_NODES, parseBootstrapList, PUBLIC_FALLBACK_BOOTSTRAP_NODES, toBootstrapConfig,
} from '@antseed/node/discovery'
import type { NetworkCLIConfig } from '../../config/types.js'
import type { VerifierCLIConfig } from '../config-schema.js'
import type { ChannelNetworkOptions } from './network.js'

/** TCP port of the channel, next to the 6881 (DHT) and 6882 of Antseed's nodes. */
export const DEFAULT_CHANNEL_PORT = 6883

export function channelEnabled(config: Pick<VerifierCLIConfig, 'channel'> | undefined): boolean {
  return config?.channel?.enabled !== false
}

/** How `verifier watch` opens the channel's network: on the same DHT as buyers and sellers, with the `network` settings. */
export function channelNetworkOptions(input: {
  config: Pick<VerifierCLIConfig, 'channel'> | undefined
  network: NetworkCLIConfig | undefined
  dataDir: string
}): ChannelNetworkOptions {
  const { network } = input
  const custom = parseBootstrapList(network?.bootstrapNodes ?? [])
  const isolated = network?.noOfficialBootstrap === true
  return {
    port: input.config?.channel?.port ?? DEFAULT_CHANNEL_PORT,
    ...(network?.natTraversal !== undefined ? { natTraversal: network.natTraversal } : {}),
    ...(network?.bindHost !== undefined ? { bindHost: network.bindHost } : {}),
    dht: {
      bootstrapNodes: toBootstrapConfig(isolated ? custom : mergeBootstrapNodes(OFFICIAL_BOOTSTRAP_NODES, custom)),
      allowPrivateIPs: isPrivateDiscoveryNetwork(network),
      ...(network?.bindHost !== undefined ? { bindHost: network.bindHost } : {}),
      ...(network?.dhtOperationTimeoutMs !== undefined ? { operationTimeoutMs: network.dhtOperationTimeoutMs } : {}),
      ...(isolated ? {} : {
        knownNodesFile: join(input.dataDir, 'dht-nodes.json'),
        fallbackBootstrapNodes: toBootstrapConfig(PUBLIC_FALLBACK_BOOTSTRAP_NODES),
      }),
    },
  }
}
