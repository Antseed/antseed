import { ConnectionState } from "../types/connection.js";
import type { PeerId } from "../types/peer.js";
import type { PeerConnection } from "./connection-manager.js";

export const MAX_CONNECTION_MUX_BIND_ATTEMPTS = 3;

export class ConnectionNotOpenError extends Error {
  constructor(peerId: PeerId, state: ConnectionState) {
    super(`Connection to ${peerId} is not open (${state})`);
    this.name = "ConnectionNotOpenError";
  }
}

export function assertConnectionOpenForMux(peerId: PeerId, conn: PeerConnection): void {
  if (
    conn.state === ConnectionState.Closing
    || conn.state === ConnectionState.Closed
    || conn.state === ConnectionState.Failed
  ) {
    throw new ConnectionNotOpenError(peerId, conn.state);
  }
}

export async function retryOnConnectionNotOpen<T>(
  action: () => Promise<T>,
  maxAttempts = MAX_CONNECTION_MUX_BIND_ATTEMPTS,
): Promise<T> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await action();
    } catch (err) {
      if (!(err instanceof ConnectionNotOpenError) || attempt >= maxAttempts) {
        throw err;
      }
    }
  }
}

export function bindPeerMux<T extends object>(
  peerId: PeerId,
  conn: PeerConnection,
  muxes: Map<PeerId, T>,
  muxConnections: WeakMap<object, PeerConnection>,
  create: () => T,
  disposePrevious?: (prev: T) => void,
): T {
  assertConnectionOpenForMux(peerId, conn);
  const existing = muxes.get(peerId);
  if (existing && muxConnections.get(existing) === conn) {
    return existing;
  }
  if (existing) {
    disposePrevious?.(existing);
  }
  const mux = create();
  muxConnections.set(mux, conn);
  muxes.set(peerId, mux);
  return mux;
}

export function muxMatchesConnection<T extends object>(
  muxConnections: WeakMap<object, PeerConnection>,
  mux: T | undefined,
  conn: PeerConnection,
): T | undefined {
  return mux !== undefined && (!muxConnections.has(mux) || muxConnections.get(mux) === conn)
    ? mux
    : undefined;
}

export function muxOwnedByClosingConnection(
  muxConnections: WeakMap<object, PeerConnection>,
  mux: object | undefined,
  conn: PeerConnection,
  isCurrentSession: boolean,
): boolean {
  return mux !== undefined
    && (muxConnections.get(mux) === conn || (isCurrentSession && !muxConnections.has(mux)));
}

export function paymentMuxOwnedByConnection<
  T extends { sendsOver?: (conn: PeerConnection) => boolean },
>(
  paymentMux: T | undefined,
  conn: PeerConnection,
  fallback: boolean,
): T | undefined {
  return paymentMux
    && (typeof paymentMux.sendsOver === "function" ? paymentMux.sendsOver(conn) : fallback)
    ? paymentMux
    : undefined;
}
