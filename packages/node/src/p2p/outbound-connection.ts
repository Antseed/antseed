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
  seenFallbacks: Set<string>;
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

function isConnectionDead(conn: PeerConnection): boolean {
  return conn.state === ConnectionState.Closing
    || conn.state === ConnectionState.Closed
    || conn.state === ConnectionState.Failed;
}

function recordFallback(
  attempt: DialAttempt,
  candidate: PeerEndpoint | undefined,
  advertised: PeerEndpoint | undefined,
): void {
  if (!candidate) return;
  if (advertised && sameEndpoint(candidate, advertised)) return;
  const key = endpointKey(candidate);
  if (attempt.seenFallbacks.has(key)) return;
  attempt.seenFallbacks.add(key);
  attempt.fallback = candidate;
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
  const targetKey = `${allowPrivate ? "private:" : "public:"}${endpointKey(advertisedEndpoint)}`;
  const supersededFallbacks = new Set<string>();

  const hasReplacement = (closedConn: PeerConnection): boolean => {
    if (managerInFlight.has(peer.peerId)) return true;
    const currentActive = connectionManager.getConnection(peer.peerId);
    return currentActive !== undefined && currentActive !== closedConn && !isConnectionDead(currentActive);
  };

  while (true) {
    const usableDiscovery = validDiscoveryEndpoint && !supersededFallbacks.has(endpointKey(validDiscoveryEndpoint))
      ? validDiscoveryEndpoint
      : undefined;

    const existingInFlight = managerInFlight.get(peer.peerId);
    if (existingInFlight && existingInFlight.endpointKey === targetKey) {
      recordFallback(existingInFlight.attempt, usableDiscovery, advertisedEndpoint);
      const conn = await existingInFlight.promise;
      if (isConnectionDead(conn)) {
        const current = connectionReuseEndpoints.get(conn);
        if (current) supersededFallbacks.add(endpointKey(current.dialed));
        if (managerInFlight.get(peer.peerId) === existingInFlight) {
          managerInFlight.delete(peer.peerId);
        }
        if (hasReplacement(conn)) continue;
        throw new Error(`Connection to ${peer.peerId} closed before use`);
      }
      return conn;
    }

    const existing = connectionManager.getConnection(peer.peerId);
    let endpointChanged = false;

    // Only outbound connections have a registered endpoint; inbound ones are
    // not subject to pinned-peer routing.
    if (existing) {
      const current = connectionReuseEndpoints.get(existing);
      const changedPair = current ? getEndpointChange(current, advertisedEndpoint, usableDiscovery) : null;
      if (changedPair) {
        const [prevEndpoint, nextEndpoint] = changedPair;
        debugLog(`[Node] Peer ${peer.peerId.slice(0, 12)}... endpoint changed from ${prevEndpoint.host}:${prevEndpoint.port} to ${nextEndpoint.host}:${nextEndpoint.port}, reconnecting`);
        supersededFallbacks.add(endpointKey(prevEndpoint));
        existing.close();
        peerCapabilities.set(peer.peerId, capabilities);
        endpointChanged = true;
      }
    }

    // Reuse an already-open socket without re-querying DNS so transient DNS outages do not break live sessions.
    if (existing && !endpointChanged && !isConnectionDead(existing)) {
      debugLog(`[Node] Reusing existing connection to ${peer.peerId.slice(0, 12)}... (state=${existing.state})`);
      if (existing.state === ConnectionState.Connecting) {
        debugLog(`[Node] Waiting for connection to open...`);
        try {
          await waitForOpen(existing, peer.peerId);
        } catch (err) {
          if (hasReplacement(existing)) continue;
          throw err;
        }
        if (isConnectionDead(existing)) {
          if (hasReplacement(existing)) continue;
          throw new Error(`Connection to ${peer.peerId} closed before use`);
        }
      }
      return existing;
    }

    const attempt: DialAttempt = { seenFallbacks: new Set(supersededFallbacks) };
    recordFallback(attempt, usableDiscovery, advertisedEndpoint);

    const entry: InFlightDial = {
      endpointKey: targetKey,
      attempt,
      promise: undefined as unknown as Promise<PeerConnection>,
    };
    const isCurrentEntry = (): boolean => managerInFlight.get(peer.peerId) === entry;

    const dialEndpoint = async (
      target: PeerEndpoint | undefined,
      shouldAccept?: () => boolean,
    ): Promise<PeerConnection | null> => {
      if (target) {
        if (!allowPrivate) {
          if (isBlockedHost(target.host)) {
            throw new BlockedAddressError(`Refusing to dial blocked address: ${target.host}`);
          }
          if (options?.lookupFn) {
            await assertPublicDialAddress(target.host, options.lookupFn);
            if (!isCurrentEntry() || (shouldAccept && !shouldAccept())) return null;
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
      if (!isCurrentEntry() || (shouldAccept && !shouldAccept())) {
        conn.close();
        return null;
      }
      // Run onOpened in the same microtask resuming from waitForOpen so initial encrypted
      // TCP frames delivered via queueMicrotask after the handshake ack are never dropped.
      debugLog(`[Node] Connected to ${peer.peerId.slice(0, 12)}... via ${conn.transportDescription}`);
      peerCapabilities.set(peer.peerId, capabilities);
      try {
        onOpened(conn);
      } catch (err) {
        conn.close();
        throw err;
      }
      return conn;
    };

    const dialAndOpen = async (): Promise<PeerConnection> => {
      try {
        try {
          const conn = await dialEndpoint(advertisedEndpoint);
          if (conn) return conn;
          throw new Error(`Connection to ${peer.peerId} superseded during dial`);
        } catch (err) {
          if (allowPrivate || !(err instanceof BlockedAddressError)) {
            throw err;
          }
          let lastErr: unknown = err;
          let triedFallback: PeerEndpoint | undefined;
          // Choose the winning fallback before settling the shared promise so neither the owner
          // nor any waiter can receive an old fallback socket closed by a concurrent rotation.
          while (true) {
            const fallback = attempt.fallback;
            if (
              !fallback
              || (advertisedEndpoint && sameEndpoint(fallback, advertisedEndpoint))
              || sameEndpoint(fallback, triedFallback)
            ) {
              throw lastErr;
            }
            triedFallback = fallback;
            debugWarn(`[Node] Advertised endpoint blocked for ${peer.peerId.slice(0, 12)}..., falling back to discovery endpoint ${fallback.host}:${fallback.port}`);
            try {
              const conn = await dialEndpoint(
                fallback,
                () => !attempt.fallback || sameEndpoint(attempt.fallback, fallback),
              );
              if (conn) return conn;
              if (!isCurrentEntry()) {
                throw new Error(`Connection to ${peer.peerId} superseded during dial`);
              }
              debugLog(`[Node] Peer ${peer.peerId.slice(0, 12)}... fallback rotated during dial from ${fallback.host}:${fallback.port} to ${attempt.fallback!.host}:${attempt.fallback!.port}, reconnecting`);
            } catch (fallbackErr) {
              lastErr = fallbackErr;
              if (isCurrentEntry() && attempt.fallback && !sameEndpoint(attempt.fallback, fallback)) {
                continue;
              }
              throw fallbackErr;
            }
          }
        }
      } finally {
        if (isCurrentEntry()) {
          managerInFlight.delete(peer.peerId);
        }
      }
    };

    managerInFlight.set(peer.peerId, entry);
    entry.promise = dialAndOpen();
    const conn = await entry.promise;
    if (isConnectionDead(conn)) {
      const current = connectionReuseEndpoints.get(conn);
      if (current) supersededFallbacks.add(endpointKey(current.dialed));
      if (hasReplacement(conn)) continue;
      throw new Error(`Connection to ${peer.peerId} closed before use`);
    }
    return conn;
  }
}
