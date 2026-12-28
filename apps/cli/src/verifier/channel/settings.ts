import { hkdfSync } from 'node:crypto'
import { join } from 'node:path'
import {
  isPrivateDiscoveryNetwork, mergeBootstrapNodes, OFFICIAL_BOOTSTRAP_NODES, parseBootstrapList, PUBLIC_FALLBACK_BOOTSTRAP_NODES, toBootstrapConfig,
} from '@antseed/node/discovery'
import type { SigningKey } from 'ethers'
import type { NetworkCLIConfig } from '../../config/types.js'
import type { VerifierCLIConfig } from '../config-schema.js'
import type { ChannelNetworkOptions } from './network.js'

export function channelEnabled(config: Pick<VerifierCLIConfig, 'channel'> | undefined): boolean {
  return config?.channel?.enabled !== false
}

/** How `verifier watch` opens the channel's network: on the same DHT as buyers and sellers, with the `network` settings. */
export function channelNetworkOptions(input: {
  config: Pick<VerifierCLIConfig, 'channel'> | undefined
  network: NetworkCLIConfig | undefined
  key: SigningKey
  dataDir: string
}): ChannelNetworkOptions {
  const { network } = input
  const custom = parseBootstrapList(network?.bootstrapNodes ?? [])
  const isolated = network?.noOfficialBootstrap === true
  return {
    port: input.config?.channel?.port ?? defaultChannelPort(input.key),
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

/** The same port at every start, but another one for every auditor: a common one would show the DHT who is an auditor. */
export function defaultChannelPort(key: SigningKey): number {
  const derived = Buffer.from(hkdfSync('sha256', Buffer.from(key.privateKey.slice(2), 'hex'), '', 'antseed-auditor-channel/v1:port', 4))
  // Below the ports that systems hand out by themselves.
  return 10_000 + derived.readUInt32BE() % 22_000
}
