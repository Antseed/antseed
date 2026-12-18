import type { NodeConfig } from '@antseed/node'
import { OFFICIAL_BOOTSTRAP_NODES, parseBootstrapList, toBootstrapConfig } from '@antseed/node/discovery'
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

  if (Number.isFinite(localSeederDhtPort) && (localSeederDhtPort ?? 0) > 0) {
    const localBootstrap = `127.0.0.1:${Math.floor(localSeederDhtPort as number)}`
    if (!entries.includes(localBootstrap)) {
      entries.unshift(localBootstrap)
    }
  }

  return entries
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
  const bootstrapEntries = buildBuyerBootstrapEntries(
    network?.bootstrapNodes,
    undefined,
    network?.noOfficialBootstrap,
  )
  return {
    role: 'buyer',
    bootstrapNodes: toBootstrapConfig(parseBootstrapList(bootstrapEntries)),
    allowPrivateIPs: true,
    ...(network ? networkNodeOptions(network) : { allowPrivateAddresses: false }),
    dhtPort: 0,
    dataDir,
    autoReconcileBuyerChannels: false,
  }
}
