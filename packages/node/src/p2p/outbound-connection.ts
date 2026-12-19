import {
  assertPublicDialAddress,
  BlockedAddressError,
  isBlockedHost,
  type DialAddressLookup,
} from "../discovery/address-guard.js";
import { formatPublicAddress, parsePublicAddress, unwrapBracketedHost } from "../discovery/public-address.js";
import type { ConnectionConfig } from "../types/connection.js";
import { ConnectionState } from "../types/connection.js";
import type { PeerId, PeerInfo } from "../types/peer.js";
import { debugLog, debugWarn } from "../utils/debug.js";
import type { ConnectionManager, PeerConnection, PeerEndpoint } from "./connection-manager.js";

export interface OutboundConnectionOptions {
  allowPrivateAddresses?: boolean;
  lookupFn?: DialAddressLookup;
}

export function parsePeerAddress(address: string): PeerEndpoint {
  const parsed = parsePublicAddress(address);
  if (parsed) return parsed;
  const trimmed = address.trim();
  const unwrapped = unwrapBracketedHost(trimmed);
  if (unwrapped !== trimmed) {
    return { host: unwrapped, port: 6882 };
  }
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    const portText = trimmed.slice(lastColon + 1).trim();
    if (/^\d+$/.test(portText)) {
      const port = Number(portText);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        return { host: trimmed.slice(0, lastColon).trim(), port };
      }
    }
  }
  return { host: trimmed, port: 6882 };
}

function waitForOpen(conn: PeerConnection, peerId: PeerId): Promise<void> {
  if (conn.state === ConnectionState.Open || conn.state === ConnectionState.Authenticated) {
    return Promise.resolve();
  }
  if (conn.state === ConnectionState.Failed || conn.state === ConnectionState.Closed) {
    if (conn.failureReason instanceof BlockedAddressError) {
      return Promise.reject(conn.failureReason);
    }
    const reason = conn.failureReason?.message;
    return Promise.reject(new Error(`Connection to ${peerId} failed${reason ? `: ${reason}` : ""}`));
  }
  return new Promise<void>((resolve, reject) => {
    const onState = (state: ConnectionState): void => {
      debugLog(`[Node] Connection state: ${state}`);
      if (state === ConnectionState.Open || state === ConnectionState.Authenticated) {
        conn.off("stateChange", onState);
        resolve();
      } else if (state === ConnectionState.Failed || state === ConnectionState.Closed) {
        conn.off("stateChange", onState);
        if (conn.failureReason instanceof BlockedAddressError) {
          reject(conn.failureReason);
          return;
        }
        const reason = conn.failureReason?.message;
        reject(new Error(`Connection to ${peerId} failed${reason ? `: ${reason}` : ""}`));
      }
    };
    conn.on("stateChange", onState);
  });
}

type RecordedEndpoints = {
  advertised: PeerEndpoint;
  dialed: PeerEndpoint;
};

/**
 * Record the advertised endpoint when present, even if the connection opened
 * through discovery fallback, alongside the endpoint actually dialed. An
 * unchanged advertisement reuses a live fallback connection rather than
 * redialing it, unless discovery reports a rotated fallback endpoint.
 */
const connectionReuseEndpoints = new WeakMap<PeerConnection, RecordedEndpoints>();

type DialAttempt = {
  fallback?: PeerEndpoint;
  attemptedFallback?: PeerEndpoint;
  blockedAdvertised?: boolean;
};

type InFlightDial = {
  endpointKey: string;
  attempt: DialAttempt;
  promise: Promise<PeerConnection>;
};

// Share dial-and-fallback attempts per manager+peer so concurrent callers wait on fallback too.
const inFlightDials = new WeakMap<ConnectionManager, Map<PeerId, InFlightDial>>();

function endpointKey(endpoint: PeerEndpoint | undefined): string {
  return endpoint ? formatPublicAddress(endpoint.host, endpoint.port) : "";
}

function sameEndpoint(a: PeerEndpoint | undefined, b: PeerEndpoint | undefined): boolean {
  return a !== undefined && b !== undefined && a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port;
}

function getEndpointChange(
  current: RecordedEndpoints,
  advertised: PeerEndpoint | undefined,
  discovery: PeerEndpoint | undefined,
): [PeerEndpoint, PeerEndpoint] | null {
  const openedViaFallback = !sameEndpoint(current.dialed, current.advertised);
  if (openedViaFallback && discovery && !sameEndpoint(current.dialed, discovery)) {
    return [current.dialed, discovery];
  }
  if (advertised && !sameEndpoint(current.advertised, advertised)) {
    return [current.advertised, advertised];
  }
  return null;
}

/**
 * Reuse the live outbound connection to `peer` on `connectionManager`, or
 * open a new one. A connection whose peer moved to a new endpoint (e.g. IP
 * rotation) is closed and replaced. `onOpened` runs once for each newly
 * opened connection so the caller can wire its frame handling.
 */
export async function getOrOpenOutboundConnection(
  connectionManager: ConnectionManager,
  peer: PeerInfo,
  peerCapabilities: Map<PeerId, Set<string>>,
  onOpened: (conn: PeerConnection) => void,
  options?: OutboundConnectionOptions,
): Promise<PeerConnection> {
  const allowPrivate = options?.allowPrivateAddresses ?? false;
  const advertisedEndpoint = peer.publicAddress ? parsePeerAddress(peer.publicAddress) : undefined;
  if (advertisedEndpoint && !allowPrivate && isBlockedHost(advertisedEndpoint.host)) {
    throw new BlockedAddressError(`Refusing to dial blocked address: ${advertisedEndpoint.host}`);
  }
  const discoveryEndpoint = peer.discoveryAddress ? parsePeerAddress(peer.discoveryAddress) : undefined;
  const validDiscoveryEndpoint = discoveryEndpoint && (allowPrivate || !isBlockedHost(discoveryEndpoint.host))
    ? discoveryEndpoint
    : undefined;

  const capabilities = new Set(peer.capabilities ?? peer.metadata?.capabilities ?? []);
  peerCapabilities.set(peer.peerId, capabilities);

  let managerInFlight = inFlightDials.get(connectionManager);
  if (!managerInFlight) {
    managerInFlight = new Map();
    inFlightDials.set(connectionManager, managerInFlight);
  }
  const targetKey = endpointKey(advertisedEndpoint);

  let supersededFallback: PeerEndpoint | undefined;
  while (true) {
    const existingInFlight = managerInFlight.get(peer.peerId);
    if (!existingInFlight || existingInFlight.endpointKey !== targetKey) {
      break;
    }
    const usableDiscovery = validDiscoveryEndpoint && !sameEndpoint(validDiscoveryEndpoint, supersededFallback)
      ? validDiscoveryEndpoint
      : undefined;
    if (usableDiscovery && !sameEndpoint(existingInFlight.attempt.fallback, usableDiscovery)) {
      existingInFlight.attempt.fallback = usableDiscovery;
    }
    try {
      const conn = await existingInFlight.promise;
      const current = connectionReuseEndpoints.get(conn);
      const closed = conn.state === ConnectionState.Closed || conn.state === ConnectionState.Failed;
      if (closed) {
        supersededFallback = current?.dialed;
        if (managerInFlight.get(peer.peerId) === existingInFlight) {
          managerInFlight.delete(peer.peerId);
        }
        continue;
      }
      if (current && getEndpointChange(current, advertisedEndpoint, usableDiscovery)) {
        if (managerInFlight.get(peer.peerId) === existingInFlight) {
          managerInFlight.delete(peer.peerId);
        }
        continue;
      }
      return conn;
    } catch (err) {
      // If the shared dial hit a blocked advertisement without trying this caller's fresher fallback,
      // loop back so concurrent refreshed waiters join a single replacement dial.
      const hasUntriedFallback = !allowPrivate
        && existingInFlight.attempt.blockedAdvertised === true
        && usableDiscovery !== undefined
        && !sameEndpoint(usableDiscovery, advertisedEndpoint)
        && !sameEndpoint(usableDiscovery, existingInFlight.attempt.attemptedFallback);
      if (!hasUntriedFallback) {
        throw err;
      }
      if (managerInFlight.get(peer.peerId) === existingInFlight) {
        managerInFlight.delete(peer.peerId);
      }
    }
  }

  const existing = connectionManager.getConnection(peer.peerId);
  let endpointChanged = false;

  // Only outbound connections have a registered endpoint; inbound ones are
  // not subject to pinned-peer routing.
  if (existing) {
    const current = connectionReuseEndpoints.get(existing);
    const changedPair = current ? getEndpointChange(current, advertisedEndpoint, validDiscoveryEndpoint) : null;
    if (changedPair) {
      const [prevEndpoint, nextEndpoint] = changedPair;
      debugLog(`[Node] Peer ${peer.peerId.slice(0, 12)}... endpoint changed from ${prevEndpoint.host}:${prevEndpoint.port} to ${nextEndpoint.host}:${nextEndpoint.port}, reconnecting`);
      existing.close();
      peerCapabilities.set(peer.peerId, capabilities);
      endpointChanged = true;
    }
  }

  // Reuse an already-open socket without re-querying DNS so transient DNS outages do not break live sessions.
  if (
    existing && !endpointChanged &&
    existing.state !== ConnectionState.Closed &&
    existing.state !== ConnectionState.Failed
  ) {
    debugLog(`[Node] Reusing existing connection to ${peer.peerId.slice(0, 12)}... (state=${existing.state})`);
    if (existing.state === ConnectionState.Connecting) {
      debugLog(`[Node] Waiting for connection to open...`);
      await waitForOpen(existing, peer.peerId);
    }
    return existing;
  }

  const dialEndpoint = async (target: PeerEndpoint | undefined): Promise<PeerConnection> => {
    if (target) {
      if (!allowPrivate) {
        if (isBlockedHost(target.host)) {
          throw new BlockedAddressError(`Refusing to dial blocked address: ${target.host}`);
        }
        if (options?.lookupFn) {
          await assertPublicDialAddress(target.host, options.lookupFn);
        }
      }
      connectionManager.registerPeerEndpoint(peer.peerId, target);
      debugLog(`[Node] Connecting to ${peer.peerId.slice(0, 12)}... at ${target.host}:${target.port}`);
    } else {
      debugWarn(`[Node] Peer ${peer.peerId.slice(0, 12)}... has no public address`);
    }

    const connConfig: ConnectionConfig = {
      remotePeerId: peer.peerId,
      isInitiator: true,
      remoteCapabilities: [...capabilities],
    };
    const conn = connectionManager.createConnection(connConfig);
    if (target) {
      connectionReuseEndpoints.set(conn, {
        advertised: advertisedEndpoint ?? target,
        dialed: target,
      });
    }
    await waitForOpen(conn, peer.peerId);
    // Run onOpened in the same microtask resuming from waitForOpen so initial encrypted
    // TCP frames delivered via queueMicrotask after the handshake ack are never dropped.
    debugLog(`[Node] Connected to ${peer.peerId.slice(0, 12)}... via ${conn.transportDescription}`);
    peerCapabilities.set(peer.peerId, capabilities);
    onOpened(conn);
    return conn;
  };

  const dialAndOpen = async (attempt: DialAttempt): Promise<PeerConnection> => {
    try {
      return await dialEndpoint(advertisedEndpoint);
    } catch (err) {
      if (err instanceof BlockedAddressError) {
        attempt.blockedAdvertised = true;
      }
      // If DNS blocked an advertised hostname override, retry once against the freshest verified discovery endpoint.
      const fallback = !allowPrivate && err instanceof BlockedAddressError ? attempt.fallback : undefined;
      if (!fallback || (advertisedEndpoint && sameEndpoint(fallback, advertisedEndpoint))) {
        throw err;
      }
      attempt.attemptedFallback = fallback;
      debugWarn(`[Node] Advertised endpoint blocked for ${peer.peerId.slice(0, 12)}..., falling back to discovery endpoint ${fallback.host}:${fallback.port}`);
      return await dialEndpoint(fallback);
    }
  };

  const attempt: DialAttempt = { fallback: validDiscoveryEndpoint };
  const promise = dialAndOpen(attempt);
  const entry: InFlightDial = { endpointKey: targetKey, attempt, promise };
  managerInFlight.set(peer.peerId, entry);
  try {
    return await promise;
  } finally {
    if (managerInFlight.get(peer.peerId) === entry) {
      managerInFlight.delete(peer.peerId);
    }
  }
}
