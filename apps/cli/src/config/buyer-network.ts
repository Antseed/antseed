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
}

export const SCOPED_DISCOVERED_PEERS_VERSION = 1

export interface ScopedDiscoveredPeers {
  version: typeof SCOPED_DISCOVERED_PEERS_VERSION
  scope: string
  peers: unknown[]
  updatedAt: number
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
  const bootstrapNodes = [...new Set(
    buildBuyerBootstrapNodes(network).map((entry) => `${entry.host.trim().toLowerCase()}:${entry.port}`),
  )].sort()
  return {
    scope: JSON.stringify({
      noOfficialBootstrap,
      allowPrivateAddresses,
      bootstrapNodes,
    }),
  }
}

function samePersistedPeerSummary(left: unknown, right: unknown): boolean {
  if (!left || typeof left !== 'object' || !right || typeof right !== 'object') return false
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  return a.peerId === b.peerId
    && a.publicAddress === b.publicAddress
    && a.discoveryAddress === b.discoveryAddress
    && a.lastSeen === b.lastSeen
    && a.lastReachedAt === b.lastReachedAt
}

/**
 * Read the versioned scoped peer envelope from a parsed `buyer.state.json`.
 * Returns null if the envelope is absent/malformed or if a downgraded buyer
 * overwrote top-level `discoveredPeers` / `peersUpdatedAt` while preserving
 * unknown keys from an earlier upgraded run.
 */
export function readScopedDiscoveredPeers(parsed: unknown): ScopedDiscoveredPeers | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const raw = record.scopedDiscoveredPeers
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const envelope = raw as Record<string, unknown>
  if (
    envelope.version !== SCOPED_DISCOVERED_PEERS_VERSION
    || typeof envelope.scope !== 'string'
    || !Array.isArray(envelope.peers)
    || typeof envelope.updatedAt !== 'number'
    || !Number.isFinite(envelope.updatedAt)
  ) {
    return null
  }
  if (record.peersUpdatedAt !== undefined && record.peersUpdatedAt !== envelope.updatedAt) {
    return null
  }
  if (record.discoveredPeers !== undefined) {
    if (!Array.isArray(record.discoveredPeers) || record.discoveredPeers.length !== envelope.peers.length) {
      return null
    }
    for (let i = 0; i < envelope.peers.length; i += 1) {
      if (!samePersistedPeerSummary(record.discoveredPeers[i], envelope.peers[i])) {
        return null
      }
    }
  }
  return {
    version: SCOPED_DISCOVERED_PEERS_VERSION,
    scope: envelope.scope,
    peers: envelope.peers,
    updatedAt: envelope.updatedAt,
  }
}

export function matchesBuyerDiscoveryScope(
  parsed: unknown,
  expected: BuyerDiscoveryScope | null | undefined,
): boolean {
  if (!expected) return true
  const scoped = readScopedDiscoveredPeers(parsed)
  return scoped !== null && scoped.scope === expected.scope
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
