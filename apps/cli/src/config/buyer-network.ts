import type { NodeConfig } from '@antseed/node'
import {
  formatPublicAddress,
  OFFICIAL_BOOTSTRAP_NODES,
  parseBootstrapList,
  unwrapBracketedHost,
  type BootstrapNode,
} from '@antseed/node/discovery'
import { allowsPrivateAddresses, networkNodeOptions } from './network.js'
import type { NetworkCLIConfig } from './types.js'

export const BUYER_DISCOVERY_SCOPE_HEADER = 'x-antseed-discovery-scope'

export interface BuyerDiscoveryScope {
  /** Canonical identifier for the active discovery network and private-address policy. */
  scope: string
}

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
 * Deterministic scope key for live running-buyer port-reuse checks, preventing
 * an isolated buyer from silently reusing a public buyer listener (or vice versa).
 */
export function computeBuyerDiscoveryScope(network: NetworkCLIConfig | undefined): BuyerDiscoveryScope {
  const noOfficialBootstrap = network?.noOfficialBootstrap === true
  const allowPrivateAddresses = allowsPrivateAddresses(network)
  const configuredNodes = buildBuyerBootstrapNodes(network)
  const effectiveNodes = noOfficialBootstrap
    ? configuredNodes
    : [...OFFICIAL_BOOTSTRAP_NODES, ...configuredNodes]
  const bootstrapNodes = [...new Set(
    effectiveNodes.map((entry) =>
      formatPublicAddress(unwrapBracketedHost(entry.host.trim()).toLowerCase(), entry.port),
    ),
  )].sort()
  const scope = JSON.stringify({
    noOfficialBootstrap,
    allowPrivateAddresses,
    bootstrapNodes,
  }).replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return { scope }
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
