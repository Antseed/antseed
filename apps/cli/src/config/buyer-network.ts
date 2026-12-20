import type { NodeConfig } from '@antseed/node'
import {
  OFFICIAL_BOOTSTRAP_NODES,
  parseBootstrapList,
  type BootstrapNode,
} from '@antseed/node/discovery'
import { networkNodeOptions } from './network.js'
import type { NetworkCLIConfig } from './types.js'

export function buildBuyerBootstrapEntries(
  configuredBootstrapNodes: string[] | undefined,
  localSeederDhtPort?: number,
  noOfficialBootstrap = false,
): string[] {
  const configured = Array.isArray(configuredBootstrapNodes)
    ? configuredBootstrapNodes.filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
    : []
  // Isolated buyers use only explicitly configured bootstrap nodes so a local seller on a public config cannot bridge networks.
  if (noOfficialBootstrap) {
    return [...configured]
  }
  const baseEntries = configured.length > 0
    ? configured
    : OFFICIAL_BOOTSTRAP_NODES.map((node) => `${node.host}:${node.port}`)
  const entries = [...baseEntries]

  if (typeof localSeederDhtPort === 'number' && Number.isFinite(localSeederDhtPort) && localSeederDhtPort > 0) {
    const localBootstrap = `127.0.0.1:${Math.floor(localSeederDhtPort)}`
    if (!entries.includes(localBootstrap)) {
      entries.unshift(localBootstrap)
    }
  }

  return entries
}

export function buildBuyerBootstrapNodes(
  network: NetworkCLIConfig | undefined,
  localSeederDhtPort?: number,
): BootstrapNode[] {
  return parseBootstrapList(
    buildBuyerBootstrapEntries(network?.bootstrapNodes, localSeederDhtPort, network?.noOfficialBootstrap),
  )
}

/**
 * Node options for short-lived standalone buyer commands (`deposit`, `sweep`),
 * preserving discovery isolation and private-address policy while forcing an
 * ephemeral DHT port so they never collide with a running seller's fixed port.
 */
export function standaloneBuyerNodeOptions(
  network: NetworkCLIConfig | undefined,
  dataDir: string,
): NodeConfig {
  return {
    role: 'buyer',
    bootstrapNodes: buildBuyerBootstrapNodes(network),
    allowPrivateIPs: true,
    ...networkNodeOptions(network, { dhtPort: 0 }),
    dataDir,
    autoReconcileBuyerChannels: false,
  }
}
