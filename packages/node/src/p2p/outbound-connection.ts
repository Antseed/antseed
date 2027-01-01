import { BlockedAddressError, isBlockedHost } from "../discovery/address-guard.js";
import { offersAllOf } from "../discovery/service-catalog.js";
import { formatPublicAddress, parsePublicAddress, unwrapBracketedHost } from "../discovery/public-address.js";
import { isAheadOfClock } from "../reputation/model-reputation.js";
import type { ConnectionConfig } from "../types/connection.js";
import { ConnectionState } from "../types/connection.js";
import type { PeerContact, PeerId, PeerInfo } from "../types/peer.js";
import { debugLog, debugWarn } from "../utils/debug.js";
import type { ConnectionManager, PeerConnection, PeerEndpoint } from "./connection-manager.js";
import type { PeerMetadata } from "@antseed/protocol/peer-metadata";

export interface OutboundConnectionOptions {
  allowPrivateAddresses?: boolean;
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

function openFailure(conn: PeerConnection, peerId: PeerId): Error {
  if (conn.failureReason instanceof BlockedAddressError) {
    return conn.failureReason;
  }
  const reason = conn.failureReason?.message;
  return new Error(`Connection to ${peerId} failed${reason ? `: ${reason}` : ""}`);
}

function waitForOpen(conn: PeerConnection, peerId: PeerId): Promise<void> {
  if (conn.state === ConnectionState.Open || conn.state === ConnectionState.Authenticated) {
    return Promise.resolve();
  }
  if (conn.state === ConnectionState.Failed || conn.state === ConnectionState.Closed) {
    return Promise.reject(openFailure(conn, peerId));
  }
  return new Promise<void>((resolve, reject) => {
    const onState = (state: ConnectionState): void => {
      debugLog(`[Node] Connection state: ${state}`);
      if (state === ConnectionState.Open || state === ConnectionState.Authenticated) {
        conn.off("stateChange", onState);
        resolve();
      } else if (state === ConnectionState.Failed || state === ConnectionState.Closed) {
        conn.off("stateChange", onState);
        reject(openFailure(conn, peerId));
      }
    };
    conn.on("stateChange", onState);
  });
}

/** The seller contract an announcement names, to compare: lowercase, no `0x`; null when it names none. */
export function sellerContractKey(metadata: PeerMetadata | undefined): string | null {
  return metadata?.sellerContract?.toLowerCase().replace(/^0x/, "") || null;
}

/** What tells which of two states of a peer is the later one. */
type PeerVersion = {
  lastSeen: number;
  sellerContract: string | null;
  announcedAt: number;
  retainedAt: number | undefined;
  /** The peer as it was announced then, for what it offers. */
  announced: PeerInfo;
};

/**
 * Whether `a` was signed before `b`. A time too far ahead of the clock is a clock error: then the other one counts. One that
 * the buyer replaced for that stays replaced once the clock comes near it.
 */
function isSignedBefore(a: PeerVersion, b: PeerVersion): boolean {
  if (b.announced.pastAnnouncements?.includes(a.announcedAt)) return true;
  if (a.announced.pastAnnouncements?.includes(b.announcedAt)) return false;
  const now = Date.now();
  const isError = isAheadOfClock(a.announcedAt, now);
  return isError === isAheadOfClock(b.announcedAt, now) ? a.announcedAt < b.announcedAt : isError;
}

/** Whether the later signed of the two offers something the other does not: an endpoint of that one cannot serve it all. */
function hasNewOffers(a: PeerVersion, b: PeerVersion): boolean {
  if (a.announcedAt === b.announcedAt) return false;
  const [earlier, later] = isSignedBefore(a, b) ? [a, b] : [b, a];
  return !offersAllOf(earlier.announced, later.announced);
}

/** Whether `peer` is an older state than `current`, so that its endpoint must not replace the one of `current`. */
function isOlderVersion(peer: PeerVersion, current: PeerVersion): boolean {
  // The clock was set back between the two: their sightings cannot be compared, and the state from before is the older one.
  if (peer.retainedAt !== current.retainedAt) {
    if (peer.retainedAt === undefined || current.retainedAt === undefined) return peer.retainedAt === undefined;
    // Set back twice. A time that is still to come is from before the second one.
    const now = Date.now();
    if ((peer.retainedAt > now) !== (current.retainedAt > now)) return peer.retainedAt > now;
    return peer.retainedAt < current.retainedAt;
  }
  // The newest announcement says where the peer is paid and serves what it offers, also when it was seen before the older
  // one. State saved by older versions has no announcement time (0).
  if (peer.announcedAt !== current.announcedAt && (peer.sellerContract !== current.sellerContract || hasNewOffers(peer, current))) {
    return isSignedBefore(peer, current);
  }
  return peer.lastSeen < current.lastSeen;
}

/** Whether an endpoint of the earlier of the two is also one for the later. */
function sharesEndpoints(a: PeerVersion, b: PeerVersion): boolean {
  return a.sellerContract === b.sellerContract && !hasNewOffers(a, b);
}

/** Whether the sightings of the two can be compared. */
function isComparable(a: PeerVersion, b: PeerVersion): boolean {
  return a.retainedAt === b.retainedAt && sharesEndpoints(a, b);
}

/**
 * Take over `peer`, a state not older than `current` that names the same endpoint, so that later ones are compared with
 * it. Returns whether sightings from before it no longer count.
 */
function adoptVersion(current: PeerVersion, peer: PeerVersion): boolean {
  if (isComparable(current, peer)) {
    if (isSignedBefore(current, peer)) Object.assign(current, { announcedAt: peer.announcedAt, announced: peer.announced });
    current.lastSeen = Math.max(current.lastSeen, peer.lastSeen);
    return false;
  }
  Object.assign(current, peer);
  return true;
}

type RecordedEndpoints = PeerVersion & {
  advertised: PeerEndpoint;
  publicAddress: string | undefined;
  dialed: PeerEndpoint;
  supersededFallbacks: Set<string>;
};

/**
 * Record the advertised endpoint when present, even if the connection opened
 * through discovery fallback, alongside the endpoint actually dialed. An
 * unchanged advertisement reuses a live fallback connection rather than
 * redialing it, unless discovery reports a rotated fallback endpoint.
 */
const connectionReuseEndpoints = new WeakMap<PeerConnection, RecordedEndpoints>();

/** Per `PeerInfo` object passed to getOrOpenOutboundConnection: where the connection it got last leads. */
const connectedContacts = new WeakMap<PeerInfo, PeerContact | null>();

/**
 * Where the connection leads that was last handed out for this very `peer` object: a request can go out on one to
 * another endpoint than `peer` names. Null when that is not known, undefined when no connection was asked for.
 */
export function connectedContact(peer: PeerInfo): PeerContact | null | undefined {
  return connectedContacts.get(peer);
}

type DialAttempt = {
  fallback?: PeerEndpoint;
  fallbackLastSeen: number;
  seenFallbacks: Set<string>;
};

type InFlightDial = {
  /** The latest state among the callers that share the dial. */
  version: PeerVersion;
  /** What is recorded for the connection being opened now, kept in step with `version`. */
  recorded?: RecordedEndpoints;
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
  lastSeen: number,
): void {
  if (!candidate) return;
  if (advertised && sameEndpoint(candidate, advertised)) return;
  const key = endpointKey(candidate);
  if (attempt.fallback) {
    // Never let an older stale observation overwrite a fresher fallback.
    if (lastSeen < attempt.fallbackLastSeen) return;
    if (sameEndpoint(candidate, attempt.fallback)) {
      if (lastSeen > attempt.fallbackLastSeen) attempt.fallbackLastSeen = lastSeen;
      return;
    }
    if (lastSeen === attempt.fallbackLastSeen && attempt.seenFallbacks.has(key)) return;
  } else if (attempt.seenFallbacks.has(key)) {
    return;
  }
  attempt.seenFallbacks.add(key);
  attempt.fallback = candidate;
  attempt.fallbackLastSeen = lastSeen;
}

function getEndpointChange(
  current: RecordedEndpoints,
  advertised: PeerEndpoint | undefined,
  discovery: PeerEndpoint | undefined,
  peer: PeerVersion,
  advertisedBlocked: boolean,
): [PeerEndpoint, PeerEndpoint] | null {
  if (isOlderVersion(peer, current)) return null;
  // Of two states with one sighting time, an address that was left before does not count again.
  const isTied = peer.lastSeen === current.lastSeen && isComparable(peer, current);
  const openedViaFallback = !sameEndpoint(current.dialed, current.advertised);
  if (openedViaFallback && discovery && !sameEndpoint(current.dialed, discovery)) {
    if (isTied && current.supersededFallbacks.has(endpointKey(discovery))) {
      return null;
    }
    return [current.dialed, discovery];
  }
  if (openedViaFallback && !discovery && advertised && !sharesEndpoints(peer, current)) return [current.dialed, advertised];
  if (advertised && !sameEndpoint(current.advertised, advertised)) {
    if (isTied && current.supersededFallbacks.has(endpointKey(advertised))) {
      return null;
    }
    if (advertisedBlocked && discovery && sameEndpoint(current.dialed, discovery)) {
      return null;
    }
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
  const conn = await openOrReuse(connectionManager, peer, peerCapabilities, onOpened, options);
  const recorded = connectionReuseEndpoints.get(conn);
  const viaFallback = recorded && !sameEndpoint(recorded.dialed, recorded.advertised);
  const isOwn = recorded && peer.publicAddress !== undefined && sameEndpoint(recorded.advertised, parsePeerAddress(peer.publicAddress));
  connectedContacts.set(peer, recorded
    ? {
      publicAddress: viaFallback ? endpointKey(recorded.dialed) : isOwn ? peer.publicAddress : recorded.publicAddress,
      sellerContract: isOwn ? sellerContractKey(peer.metadata) : recorded.sellerContract,
    }
    : null);
  return conn;
}

async function openOrReuse(
  connectionManager: ConnectionManager,
  peer: PeerInfo,
  peerCapabilities: Map<PeerId, Set<string>>,
  onOpened: (conn: PeerConnection) => void,
  options?: OutboundConnectionOptions,
): Promise<PeerConnection> {
  const allowPrivate = options?.allowPrivateAddresses ?? false;
  const peerLastSeen = typeof peer.lastSeen === "number" && Number.isFinite(peer.lastSeen) ? peer.lastSeen : 0;
  const version: PeerVersion = {
    lastSeen: peerLastSeen,
    sellerContract: sellerContractKey(peer.metadata),
    announcedAt: peer.metadata?.timestamp ?? 0,
    retainedAt: peer.retainedAt,
    announced: peer,
  };
  const advertisedEndpoint = peer.publicAddress ? parsePeerAddress(peer.publicAddress) : undefined;
  const discoveryEndpoint = peer.discoveryAddress ? parsePeerAddress(peer.discoveryAddress) : undefined;
  const validDiscoveryEndpoint = discoveryEndpoint && (allowPrivate || !isBlockedHost(discoveryEndpoint.host))
    ? discoveryEndpoint
    : undefined;
  const advertisedBlocked = advertisedEndpoint !== undefined && !allowPrivate && isBlockedHost(advertisedEndpoint.host);
  if (advertisedBlocked && !validDiscoveryEndpoint) {
    throw new BlockedAddressError(`Refusing to dial blocked address: ${advertisedEndpoint.host}`);
  }

  const capabilities = new Set(peer.capabilities ?? peer.metadata?.capabilities ?? []);
  peerCapabilities.set(peer.peerId, capabilities);

  let managerInFlight = inFlightDials.get(connectionManager);
  if (!managerInFlight) {
    managerInFlight = new Map();
    inFlightDials.set(connectionManager, managerInFlight);
  }
  const targetKey = `${allowPrivate ? "private:" : "public:"}${endpointKey(advertisedEndpoint)}`;
  const supersededFallbacks = new Set<string>();
  let followedReplacement = false;

  const hasReplacement = (closedConn?: PeerConnection): boolean => {
    if (managerInFlight.has(peer.peerId)) return true;
    const currentActive = connectionManager.getConnection(peer.peerId);
    return currentActive !== undefined && currentActive !== closedConn && !isConnectionDead(currentActive);
  };

  while (true) {
    const usableDiscovery = validDiscoveryEndpoint && !supersededFallbacks.has(endpointKey(validDiscoveryEndpoint))
      ? validDiscoveryEndpoint
      : undefined;

    const existingInFlight = managerInFlight.get(peer.peerId);
    if (existingInFlight && (followedReplacement || existingInFlight.endpointKey === targetKey || isOlderVersion(version, existingInFlight.version))) {
      if (existingInFlight.endpointKey === targetKey) {
        const { attempt, version: shared, recorded } = existingInFlight;
        if (!isOlderVersion(version, shared)) {
          if (!sharesEndpoints(version, shared)) {
            attempt.seenFallbacks.clear();
            attempt.fallback = undefined;
          }
          if (adoptVersion(shared, version)) attempt.fallbackLastSeen = -Infinity;
          if (recorded) adoptVersion(recorded, version);
        }
        if (isComparable(version, shared)) {
          recordFallback(attempt, usableDiscovery, advertisedEndpoint, peerLastSeen);
        }
      }
      let conn: PeerConnection;
      try {
        conn = await existingInFlight.promise;
      } catch (err) {
        const displaced = managerInFlight.get(peer.peerId) !== existingInFlight;
        if (!displaced) {
          managerInFlight.delete(peer.peerId);
        }
        if (!(err instanceof BlockedAddressError) && hasReplacement()) {
          if (displaced) followedReplacement = true;
          continue;
        }
        throw err;
      }
      if (isConnectionDead(conn)) {
        const current = connectionReuseEndpoints.get(conn);
        if (current) supersededFallbacks.add(endpointKey(current.dialed));
        const displaced = managerInFlight.get(peer.peerId) !== existingInFlight;
        if (!displaced) {
          managerInFlight.delete(peer.peerId);
        }
        if (hasReplacement(conn)) {
          if (displaced) followedReplacement = true;
          continue;
        }
        throw new Error(`Connection to ${peer.peerId} closed before use`);
      }
      return conn;
    }

    const existing = connectionManager.getConnection(peer.peerId);
    let endpointChanged = false;

    // Only outbound connections have a registered endpoint; inbound ones are
    // not subject to pinned-peer routing.
    if (existing && !followedReplacement) {
      const current = connectionReuseEndpoints.get(existing);
      const changedPair = current
        ? getEndpointChange(current, advertisedEndpoint, usableDiscovery, version, advertisedBlocked)
        : null;
      if (changedPair) {
        const [prevEndpoint, nextEndpoint] = changedPair;
        debugLog(`[Node] Peer ${peer.peerId.slice(0, 12)}... endpoint changed from ${prevEndpoint.host}:${prevEndpoint.port} to ${nextEndpoint.host}:${nextEndpoint.port}, reconnecting`);
        if (current && peerLastSeen === current.lastSeen && isComparable(version, current)) {
          for (const prevSuperseded of current.supersededFallbacks) {
            supersededFallbacks.add(prevSuperseded);
          }
        }
        supersededFallbacks.add(endpointKey(prevEndpoint));
        existing.close();
        peerCapabilities.set(peer.peerId, capabilities);
        endpointChanged = true;
      } else if (current && sameEndpoint(current.advertised, advertisedEndpoint) && !isOlderVersion(version, current)) {
        adoptVersion(current, version);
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
          if (hasReplacement(existing)) {
            followedReplacement = true;
            continue;
          }
          throw err;
        }
        if (isConnectionDead(existing)) {
          if (hasReplacement(existing)) {
            followedReplacement = true;
            continue;
          }
          throw new Error(`Connection to ${peer.peerId} closed before use`);
        }
      }
      return existing;
    }

    const attempt: DialAttempt = { fallbackLastSeen: -Infinity, seenFallbacks: new Set(supersededFallbacks) };
    recordFallback(attempt, usableDiscovery, advertisedEndpoint, peerLastSeen);

    const entry: InFlightDial = {
      version: { ...version },
      endpointKey: targetKey,
      attempt,
      promise: undefined as unknown as Promise<PeerConnection>,
    };
    const isCurrentEntry = (): boolean => managerInFlight.get(peer.peerId) === entry;

    const dialEndpoint = async (
      target: PeerEndpoint | undefined,
      recordedLastSeen: number,
      shouldAccept?: () => boolean,
    ): Promise<PeerConnection | null> => {
      if (target) {
        if (!allowPrivate && isBlockedHost(target.host)) {
          throw new BlockedAddressError(`Refusing to dial blocked address: ${target.host}`);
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
        const targetKeyStr = endpointKey(target);
        const recordedSuperseded = new Set<string>(supersededFallbacks);
        for (const seenKey of attempt.seenFallbacks) {
          if (seenKey !== targetKeyStr) recordedSuperseded.add(seenKey);
        }
        entry.recorded = {
          ...entry.version,
          advertised: advertisedEndpoint ?? target,
          publicAddress: peer.publicAddress,
          dialed: target,
          lastSeen: recordedLastSeen,
          supersededFallbacks: recordedSuperseded,
        };
        connectionReuseEndpoints.set(conn, entry.recorded);
      }
      await waitForOpen(conn, peer.peerId);
      if (!isCurrentEntry() || (shouldAccept && !shouldAccept())) {
        conn.close();
        return null;
      }
      // A fallback is recorded with its own sighting time: the peer can have been seen later.
      const recorded = connectionReuseEndpoints.get(conn);
      if (recorded) adoptVersion(recorded, entry.version);
      // From now on this is an open connection: a caller that comes before the others have it checks it as one.
      managerInFlight.delete(peer.peerId);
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
          const conn = await dialEndpoint(advertisedEndpoint, peerLastSeen);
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
            const fallbackLastSeen = Number.isFinite(attempt.fallbackLastSeen) ? attempt.fallbackLastSeen : entry.version.lastSeen;
            debugWarn(`[Node] Advertised endpoint blocked for ${peer.peerId.slice(0, 12)}..., falling back to discovery endpoint ${fallback.host}:${fallback.port}`);
            try {
              const conn = await dialEndpoint(
                fallback,
                fallbackLastSeen,
                () => sameEndpoint(attempt.fallback, fallback),
              );
              if (conn) return conn;
              if (!isCurrentEntry()) {
                throw new Error(`Connection to ${peer.peerId} superseded during dial`);
              }
              // It was open but no longer wanted, so it can be dialed again.
              triedFallback = undefined;
              debugLog(`[Node] Peer ${peer.peerId.slice(0, 12)}... fallback rotated during dial from ${fallback.host}:${fallback.port} to ${endpointKey(attempt.fallback) || "none"}, reconnecting`);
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
    let conn: PeerConnection;
    try {
      conn = await entry.promise;
    } catch (err) {
      if (!(err instanceof BlockedAddressError) && !isCurrentEntry() && hasReplacement()) {
        followedReplacement = true;
        continue;
      }
      throw err;
    }
    if (isConnectionDead(conn)) {
      const current = connectionReuseEndpoints.get(conn);
      if (current) supersededFallbacks.add(endpointKey(current.dialed));
      if (hasReplacement(conn)) {
        followedReplacement = true;
        continue;
      }
      throw new Error(`Connection to ${peer.peerId} closed before use`);
    }
    return conn;
  }
}
