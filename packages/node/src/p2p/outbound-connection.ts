import {
  assertPublicDialAddress,
  BlockedAddressError,
  isBlockedHost,
  type DialAddressLookup,
} from "../discovery/address-guard.js";
import { parsePublicAddress } from "../discovery/public-address.js";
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
  const bracket = /^\[([^\]]+)\]$/.exec(trimmed);
  if (bracket) {
    return { host: bracket[1]!.trim(), port: 6882 };
  }
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    const portText = trimmed.slice(lastColon + 1).trim();
    if (/^\d+$/.test(portText)) {
      return { host: trimmed.slice(0, lastColon).trim(), port: parseInt(portText, 10) };
    }
  }
  return { host: trimmed, port: 6882 };
}

function waitForOpen(conn: PeerConnection, peerId: PeerId): Promise<void> {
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

/**
 * The endpoint each outbound connection was opened against. Kept per
 * connection rather than read from ConnectionManager's static endpoint map,
 * which every buyer identity shares: once one identity reconnects to a moved
 * peer, the shared map already holds the new endpoint and would hide the move
 * from the other identities' stale connections.
 */
const connectionEndpoints = new WeakMap<PeerConnection, PeerEndpoint>();

type InFlightDial = {
  endpointKey: string;
  promise: Promise<PeerConnection>;
};

// Share dial-and-fallback attempts per manager+peer so concurrent callers wait on fallback too.
const inFlightDials = new WeakMap<ConnectionManager, Map<PeerId, InFlightDial>>();

function endpointKey(endpoint: PeerEndpoint | undefined): string {
  return endpoint ? `${endpoint.host}:${endpoint.port}` : "";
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

  const capabilities = new Set(peer.capabilities ?? peer.metadata?.capabilities ?? []);
  peerCapabilities.set(peer.peerId, capabilities);

  let managerInFlight = inFlightDials.get(connectionManager);
  if (!managerInFlight) {
    managerInFlight = new Map();
    inFlightDials.set(connectionManager, managerInFlight);
  }
  const targetKey = endpointKey(advertisedEndpoint);
  const existingInFlight = managerInFlight.get(peer.peerId);
  if (existingInFlight && existingInFlight.endpointKey === targetKey) {
    return existingInFlight.promise;
  }

  const existing = connectionManager.getConnection(peer.peerId);
  let endpointChanged = false;

  // Only outbound connections have a registered endpoint; inbound ones are
  // not subject to pinned-peer routing.
  if (existing && advertisedEndpoint) {
    const currentEndpoint = connectionEndpoints.get(existing);
    if (currentEndpoint && (currentEndpoint.host !== advertisedEndpoint.host || currentEndpoint.port !== advertisedEndpoint.port)) {
      debugLog(`[Node] Peer ${peer.peerId.slice(0, 12)}... endpoint changed from ${currentEndpoint.host}:${currentEndpoint.port} to ${advertisedEndpoint.host}:${advertisedEndpoint.port}, reconnecting`);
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
    const reuseEndpoint = advertisedEndpoint ?? target;
    if (reuseEndpoint) connectionEndpoints.set(conn, reuseEndpoint);
    await waitForOpen(conn, peer.peerId);
    return conn;
  };

  let settled = false;
  let inFlightEntry: InFlightDial | undefined;
  const promise = (async () => {
    try {
      let conn: PeerConnection;
      try {
        conn = await dialEndpoint(advertisedEndpoint);
      } catch (err) {
        // If DNS blocked an advertised hostname override, retry once against the verified discovery endpoint.
        const fallback = !allowPrivate && err instanceof BlockedAddressError && peer.discoveryAddress
          ? parsePeerAddress(peer.discoveryAddress)
          : undefined;
        if (!fallback || (advertisedEndpoint && fallback.host === advertisedEndpoint.host && fallback.port === advertisedEndpoint.port)) {
          throw err;
        }
        debugWarn(`[Node] Advertised endpoint blocked for ${peer.peerId.slice(0, 12)}..., falling back to discovery endpoint ${fallback.host}:${fallback.port}`);
        conn = await dialEndpoint(fallback);
      }

      debugLog(`[Node] Connected to ${peer.peerId.slice(0, 12)}... via ${conn.transportDescription}`);
      peerCapabilities.set(peer.peerId, capabilities);
      onOpened(conn);
      return conn;
    } finally {
      settled = true;
      if (inFlightEntry && managerInFlight.get(peer.peerId) === inFlightEntry) {
        managerInFlight.delete(peer.peerId);
      }
    }
  })();

  if (!settled) {
    inFlightEntry = { endpointKey: targetKey, promise };
    managerInFlight.set(peer.peerId, inFlightEntry);
  }
  return promise;
}
