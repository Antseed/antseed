import type { NodeConfig } from '@antseed/node'
import {
  OFFICIAL_BOOTSTRAP_NODES,
  parseBootstrapList,
  toBootstrapConfig,
  type BootstrapNode,
} from '@antseed/node/discovery'
import { allowsPrivateAddresses, networkNodeOptions } from './network.js'
import type { NetworkCLIConfig } from './types.js'

export interface BuyerDiscoveryScope {
  /** Canonical identifier for the active discovery network and private-address policy. */
  scope: string
  /** True when isolated discovery or private-address dialing is active (legacy unscoped caches must not hydrate). */
  isolated: boolean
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

  if (Number.isFinite(localSeederDhtPort) && (localSeederDhtPort ?? 0) > 0) {
    const localBootstrap = `127.0.0.1:${Math.floor(localSeederDhtPort as number)}`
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
  return toBootstrapConfig(
    parseBootstrapList(
      buildBuyerBootstrapEntries(network?.bootstrapNodes, localSeederDhtPort, network?.noOfficialBootstrap),
    ),
  )
}

/**
 * Deterministic scope key for persisted buyer peer caches (`buyer.state.json`),
 * preventing public-network cached sellers from leaking into an isolated run
 * (or vice versa) when both reuse the same data directory.
 */
export function computeBuyerDiscoveryScope(network: NetworkCLIConfig | undefined): BuyerDiscoveryScope {
  const noOfficialBootstrap = network?.noOfficialBootstrap === true
  const allowPrivateAddresses = allowsPrivateAddresses(network)
  const bootstrapNodes = buildBuyerBootstrapNodes(network)
    .map((entry) => `${entry.host.trim().toLowerCase()}:${entry.port}`)
    .sort()
  return {
    scope: JSON.stringify({
      noOfficialBootstrap,
      allowPrivateAddresses,
      bootstrapNodes,
    }),
    isolated: noOfficialBootstrap || allowPrivateAddresses,
  }
}

export function matchesBuyerDiscoveryScope(
  parsed: unknown,
  expected: BuyerDiscoveryScope | null | undefined,
): boolean {
  if (!expected) return true
  const savedScope = parsed && typeof parsed === 'object'
    && typeof (parsed as { discoveryScope?: unknown }).discoveryScope === 'string'
    ? (parsed as { discoveryScope: string }).discoveryScope
    : null
  if (savedScope !== null) {
    return savedScope === expected.scope
  }
  return !expected.isolated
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
    ...networkNodeOptions(network ?? { bootstrapNodes: [] }, { dhtPort: 0 }),
    dataDir,
    autoReconcileBuyerChannels: false,
  }
}
