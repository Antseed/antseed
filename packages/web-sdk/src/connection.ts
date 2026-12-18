/**
 * Browser transport to one seller: relay-signaled WebRTC DataChannel carrying
 * Antseed protocol frames. Satisfies @antseed/buyer-core's BuyerConnection
 * interface; all request/payment logic lives in the shared buyer machinery.
 */

import type { Signer } from 'ethers';
import {
  CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  CONNECTION_CAPABILITY_SIGNED_SDP_V1,
  ConnectionState,
  FrameDecoder,
  MessageType,
  encodeFrame,
  toPeerId,
  type FramedMessage,
  type PeerId,
} from '@antseed/protocol';
import {
  SdpNonceReplayGuard,
  buildHelloEnvelope,
  buildSdpAuthEnvelope,
  verifySdpAuthEnvelope,
} from './identity.js';
import {
  SignalingSocket,
  abortSignalError,
  type SignalingMessage,
  type WebSocketCtor,
} from './signaling.js';

export interface RtcEnvironment {
  RTCPeerConnection: typeof RTCPeerConnection;
  WebSocket: WebSocketCtor;
}

/** How the selected ICE candidate pair reaches the seller. */
export interface ConnectionPathInfo {
  /** 'relay' when traffic flows through a TURN server, 'direct' otherwise. */
  path: 'direct' | 'relay' | 'unknown';
}

export interface ConnectionOptions {
  connectTimeoutMs?: number;
  /**
   * STUN/TURN servers: bare `stun:`/`turn:` URL strings, or full
   * RTCIceServer entries when TURN credentials are needed.
   */
  iceServers?: (string | RTCIceServer)[];
  /** Pass 'relay' to force TURN-only paths (privacy: hides the client IP from the seller). */
  iceTransportPolicy?: RTCIceTransportPolicy;
  capabilities?: string[];
  /** Expected seller peerId (40 hex chars) used to authenticate incoming SDP answers. */
  sellerPeerId?: PeerId | string;
  /** Verified capabilities advertised by the seller, used to enforce signed SDP. */
  sellerCapabilities?: string[];
  /**
   * Require signed SDP answers (fail closed on unsigned or invalid signatures).
   * Automatically enforced whenever the seller advertises `transport.signed-sdp.v1`
   * or `requireSecureTransport` is true; defaults to rollout-compatible false otherwise.
   */
  requireSignedSdp?: boolean;
  /** Refuse unsigned SDP even if requireSignedSdp is false. */
  requireSecureTransport?: boolean;
  /** Shared replay guard for seller SDP auth nonces across reconnects. */
  replayGuard?: SdpNonceReplayGuard;
  /** Optional signal to cancel an in-flight connection handshake before it opens. */
  signal?: AbortSignal;
  /**
   * Called once after the DataChannel opens with the selected path kind.
   * Deliberately coarse — no addresses or raw ICE candidates are exposed.
   */
  onConnectionInfo?: (info: ConnectionPathInfo) => void;
}

/** @deprecated Use ConnectionPathInfo. */
export type ConnectionInfo = ConnectionPathInfo;

const DATA_CHANNEL_LABEL = 'antseed-data';
const PING_INTERVAL_MS = 15_000;
const MAX_MISSED_PONGS = 3;
const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
];
const DEFAULT_CAPABILITIES = [
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
  CONNECTION_CAPABILITY_SIGNED_SDP_V1,
];
const BRIDGE_URL_PEER_ID_REGEX = /(?:^|\/)bridge\/([0-9a-fA-F]{40})\/?$/;

function extractPeerIdFromBridgeUrl(relayBridgeUrl: string): PeerId | null {
  try {
    const base = typeof globalThis.location?.href === 'string'
      ? globalThis.location.href
      : 'http://localhost';
    const match = BRIDGE_URL_PEER_ID_REGEX.exec(new URL(relayBridgeUrl, base).pathname);
    return match?.[1] ? toPeerId(match[1].toLowerCase()) : null;
  } catch {
    return null;
  }
}

/** @internal Monotonically merges configured and discovered seller capabilities. */
export function mergeSellerCapabilities(
  configured?: readonly string[],
  discovered?: readonly string[],
): string[] | undefined {
  if (!configured?.length && !discovered?.length) return undefined;
  return Array.from(new Set([...(configured ?? []), ...(discovered ?? [])]));
}

/** @internal Shared policy predicate used by both session reuse and the WebRTC handshake. */
export function requiresSignedSdp(
  options?: Pick<ConnectionOptions, 'requireSignedSdp' | 'requireSecureTransport' | 'sellerCapabilities'>,
  sellerCapabilities?: readonly string[],
): boolean {
  return (
    options?.requireSecureTransport === true
    || options?.sellerCapabilities?.includes(CONNECTION_CAPABILITY_SIGNED_SDP_V1) === true
    || sellerCapabilities?.includes(CONNECTION_CAPABILITY_SIGNED_SDP_V1) === true
    || options?.requireSignedSdp === true
  );
}

function raceWithAbortAndDeadline<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  deadlineMs: number,
  timeoutMs: number,
): Promise<T> {
  if (signal?.aborted) {
    void promise.catch(() => {});
    return Promise.reject(abortSignalError(signal));
  }
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    void promise.catch(() => {});
    return Promise.reject(new Error(`connection timeout after ${timeoutMs}ms`));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      cb();
    };
    const onAbort = (): void => finish(() => reject(abortSignalError(signal!)));
    const timer = setTimeout(
      () => finish(() => reject(new Error(`connection timeout after ${timeoutMs}ms`))),
      remainingMs,
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (err: unknown) => finish(() => reject(err)),
    );
  });
}

type StateListener = (state: ConnectionState) => void;

export class SellerConnection {
  private decoder = new FrameDecoder();
  private messageId = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private missedPongs = 0;
  private awaitingPong = false;
  private _state: ConnectionState = ConnectionState.Connecting;
  private _authenticatedSdp = false;
  private stateListeners = new Set<StateListener>();

  /** Set by the session wiring; receives every non-keepalive inbound frame. */
  onFrame: (frame: FramedMessage) => void = () => {};
  onClose: (reason: string) => void = () => {};

  private constructor(
    private readonly pc: RTCPeerConnection,
    private readonly dc: RTCDataChannel,
    private readonly signaling: SignalingSocket,
  ) {}

  static async connect(
    relayBridgeUrl: string,
    signer: Signer,
    env: RtcEnvironment,
    options: ConnectionOptions = {},
  ): Promise<SellerConnection> {
    const connectTimeoutMs = options.connectTimeoutMs ?? 30_000;
    const connectDeadlineMs = Date.now() + connectTimeoutMs;
    const requireSignedSdp = requiresSignedSdp(options);
    const explicitSellerPeerId = options.sellerPeerId !== undefined
      ? toPeerId(options.sellerPeerId.toLowerCase())
      : null;
    const bridgeUrlPeerId = extractPeerIdFromBridgeUrl(relayBridgeUrl);
    if (explicitSellerPeerId && bridgeUrlPeerId && explicitSellerPeerId !== bridgeUrlPeerId) {
      throw new Error('sellerPeerId does not match bridge URL peerId');
    }
    const expectedSellerPeerId = explicitSellerPeerId ?? bridgeUrlPeerId;
    if (requireSignedSdp && !expectedSellerPeerId) {
      throw new Error('sellerPeerId is required to verify signed SDP');
    }

    const signal = options.signal;
    if (signal?.aborted) {
      throw abortSignalError(signal);
    }

    const replayGuard = options.replayGuard ?? new SdpNonceReplayGuard();
    const capabilities = options.capabilities ? [...options.capabilities] : [...DEFAULT_CAPABILITIES];
    const signaling = await raceWithAbortAndDeadline(
      SignalingSocket.connect(relayBridgeUrl, env.WebSocket, signal),
      signal,
      connectDeadlineMs,
      connectTimeoutMs,
    );

    let conn: SellerConnection | null = null;
    let aborted = Boolean(signal?.aborted);
    let failActiveConnect: ((err: Error) => void) | null = null;
    const onAbort = (): void => {
      aborted = true;
      signaling.close();
      failActiveConnect?.(abortSignalError(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      if (aborted) throw abortSignalError(signal!);
      // Explicit legacy mode (!requireSignedSdp) sends a v1 hello so v1-only sellers can verify it;
      // secure mode binds capabilities into a v2 hello and never downgrades on failure.
      const hello = await raceWithAbortAndDeadline(
        requireSignedSdp
          ? buildHelloEnvelope(signer, capabilities)
          : buildHelloEnvelope(signer),
        signal,
        connectDeadlineMs,
        connectTimeoutMs,
      );
      if (aborted) throw abortSignalError(signal!);
      signaling.sendHello({
        type: 'hello',
        auth: hello,
        capabilities,
      });

      const pc = new env.RTCPeerConnection({
        iceServers: (options.iceServers ?? DEFAULT_ICE_SERVERS).map((server) =>
          typeof server === 'string' ? { urls: server } : server,
        ),
        ...(options.iceTransportPolicy ? { iceTransportPolicy: options.iceTransportPolicy } : {}),
      });
      const dc = pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
      dc.binaryType = 'arraybuffer';

      const activeConn = new SellerConnection(pc, dc, signaling);
      conn = activeConn;

      let earlyError: Error | null = null;
      let dataChannelOpen = false;
      let finalAnswerApplied = false;
      let connectCompleted = false;
      let resolveConnect: (() => void) | null = null;
      let rejectConnect: ((err: Error) => void) | null = null;
      const isSignalingDone = (): boolean =>
        connectCompleted || activeConn.state === ConnectionState.Open || activeConn.state === ConnectionState.Closed;
      const failConnect = (err: Error): void => {
        if (isSignalingDone()) return;
        earlyError ??= err;
        activeConn.fail(err.message);
        rejectConnect?.(err);
      };
      failActiveConnect = failConnect;

      const tryCompleteConnect = (): void => {
        if (connectCompleted || isSignalingDone() || aborted) return;
        if (!dataChannelOpen || !finalAnswerApplied) return;
        if (requireSignedSdp && !activeConn.authenticatedSdp) {
          failConnect(new Error(`Seller ${expectedSellerPeerId ?? 'unknown'} opened channel without verified SDP`));
          return;
        }
        // Transition synchronously and detach signaling handlers only once BOTH the
        // DataChannel is open AND a final SDP answer has been installed.
        connectCompleted = true;
        activeConn.setState(ConnectionState.Open);
        signaling.onMessage = () => {};
        signaling.onClose = () => {};
        rejectConnect = null;
        resolveConnect?.();
      };

      dc.onopen = () => {
        dataChannelOpen = true;
        tryCompleteConnect();
      };
      dc.onerror = (event) => {
        failConnect(new Error(`datachannel error: ${String((event as ErrorEvent).message ?? event)}`));
      };
      dc.onclose = () => {
        if (!connectCompleted) {
          failConnect(new Error('datachannel closed before handshake completed'));
        }
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          failConnect(earlyError ?? new Error(`peer connection ${pc.connectionState}`));
        }
      };

      let offerSent = false;
      const pendingLocalCandidates: { candidate: string; mid: string }[] = [];
      pc.onicecandidate = (event) => {
        if (aborted || isSignalingDone() || !event.candidate?.candidate) return;
        const msg = {
          candidate: event.candidate.candidate,
          mid: event.candidate.sdpMid ?? '0',
        };
        if (!offerSent) {
          pendingLocalCandidates.push(msg);
          return;
        }
        signaling.sendSignal({ type: 'candidate', ...msg });
      };
      const applyRemoteSdp = async (msg: Extract<SignalingMessage, { type: 'sdp' }>): Promise<void> => {
        if (typeof msg.sdp !== 'string' || typeof msg.descriptionType !== 'string') {
          failConnect(new Error('malformed sdp signaling message'));
          return;
        }
        if (msg.descriptionType !== 'answer' && msg.descriptionType !== 'pranswer') {
          failConnect(new Error(`unexpected sdp descriptionType: ${msg.descriptionType}`));
          return;
        }
        let verifiedForThisSdp = false;
        if (msg.auth !== undefined) {
          const targetPeerId = expectedSellerPeerId
            ?? (typeof msg.auth?.peerId === 'string' ? msg.auth.peerId : '');
          const verified = await verifySdpAuthEnvelope({
            auth: msg.auth,
            expectedPeerId: targetPeerId,
            descriptionType: msg.descriptionType,
            sdp: msg.sdp,
            replayGuard,
          });
          if (aborted || isSignalingDone()) return;
          if (!verified.ok) {
            failConnect(new Error(`SDP signature from ${expectedSellerPeerId ?? 'remote'} rejected: ${verified.reason}`));
            return;
          }
          // Only mark authenticated when verified against a pinned expected sellerPeerId.
          verifiedForThisSdp = expectedSellerPeerId !== null;
        } else if (requireSignedSdp) {
          failConnect(new Error(`Seller ${expectedSellerPeerId ?? 'unknown'} sent unsigned SDP`));
          return;
        }
        if (aborted || isSignalingDone()) return;
        await pc.setRemoteDescription({
          type: msg.descriptionType,
          sdp: msg.sdp,
        });
        if (aborted || isSignalingDone()) return;
        if (msg.descriptionType === 'answer') {
          // Commit authentication state for the active final answer (clears any earlier pranswer).
          activeConn._authenticatedSdp = verifiedForThisSdp;
          finalAnswerApplied = true;
          tryCompleteConnect();
        }
      };

      // Serialize application: the answer and trickled candidates can arrive in
      // one WebSocket frame, and addIceCandidate before setRemoteDescription
      // settles throws InvalidStateError.
      let applyQueue: Promise<void> = Promise.resolve();
      signaling.onMessage = (msg) => {
        applyQueue = applyQueue
          .then(async () => {
            if (aborted || isSignalingDone()) return;
            if (msg.type === 'refused') {
              const reason = typeof msg.reason === 'string' && msg.reason
                ? msg.reason
                : 'seller refused connection';
              failConnect(new Error(reason));
              return;
            }
            if (msg.type === 'sdp') return applyRemoteSdp(msg);
            if (msg.type === 'candidate') {
              if (typeof msg.candidate !== 'string' || typeof msg.mid !== 'string') {
                failConnect(new Error('malformed candidate signaling message'));
                return;
              }
              await pc.addIceCandidate({ candidate: msg.candidate, sdpMid: msg.mid });
            }
          })
          .catch((err: unknown) => {
            failConnect(err instanceof Error ? err : new Error(`signaling apply failed: ${String(err)}`));
          });
      };
      signaling.onClose = (reason) => {
        void applyQueue.finally(() => {
          if (activeConn.state === ConnectionState.Connecting && !connectCompleted) {
            failConnect(new Error(`signaling closed: ${reason}`));
          }
        });
      };

      const offer = await raceWithAbortAndDeadline(
        pc.createOffer(),
        signal,
        connectDeadlineMs,
        connectTimeoutMs,
      );
      const offerSdp = offer.sdp ?? '';
      const offerAuth = await raceWithAbortAndDeadline(
        buildSdpAuthEnvelope(signer, 'offer', offerSdp),
        signal,
        connectDeadlineMs,
        connectTimeoutMs,
      );
      if (aborted) throw abortSignalError(signal!);
      if (earlyError) throw earlyError;
      await raceWithAbortAndDeadline(
        pc.setLocalDescription(offer),
        signal,
        connectDeadlineMs,
        connectTimeoutMs,
      );
      if (aborted) throw abortSignalError(signal!);
      if (earlyError) throw earlyError;
      signaling.sendSignal({
        type: 'sdp',
        sdp: offerSdp,
        descriptionType: 'offer',
        auth: offerAuth,
      });
      offerSent = true;
      for (const candidate of pendingLocalCandidates.splice(0)) {
        if (aborted || isSignalingDone()) break;
        signaling.sendSignal({ type: 'candidate', ...candidate });
      }

      await new Promise<void>((resolve, reject) => {
        if (earlyError) {
          reject(earlyError);
          return;
        }
        if (aborted) {
          reject(abortSignalError(signal!));
          return;
        }
        if (connectCompleted) {
          resolve();
          return;
        }
        const remainingMs = connectDeadlineMs - Date.now();
        if (remainingMs <= 0) {
          failConnect(new Error(`connection timeout after ${connectTimeoutMs}ms`));
          reject(earlyError ?? new Error(`connection timeout after ${connectTimeoutMs}ms`));
          return;
        }
        const timer = setTimeout(
          () => failConnect(new Error(`connection timeout after ${connectTimeoutMs}ms`)),
          remainingMs,
        );
        resolveConnect = () => {
          clearTimeout(timer);
          resolve();
        };
        rejectConnect = (err: Error) => {
          clearTimeout(timer);
          reject(err);
        };
      });

      activeConn.setState(ConnectionState.Open);
      dc.onmessage = (event) => activeConn.handleMessage(event.data as ArrayBuffer | string);
      dc.onclose = () => activeConn.fail('datachannel closed');
      dc.onerror = (event) => activeConn.fail(`datachannel error: ${String((event as ErrorEvent).message ?? event)}`);
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          activeConn.fail(`peer connection ${pc.connectionState}`);
        }
      };
      activeConn.startKeepalive();

      if (options.onConnectionInfo) {
        const report = options.onConnectionInfo;
        void classifyConnectionPath(pc).then((path) => report({ path })).catch(() => {});
      }

      // The bridge is only needed for signaling; free the relay slot (it counts
      // against the per-IP cap). The seller keeps the session alive — its
      // signaling-close handler only tears down connections still connecting.
      // There is no re-signaling/ICE-restart path that would need it later.
      signaling.onClose = () => {};
      signaling.close();
      return activeConn;
    } catch (error) {
      if (conn) conn.close();
      else signaling.close();
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  // ── BuyerConnection surface ─────────────────────────────────

  get state(): ConnectionState {
    return this._state;
  }

  /** Whether the seller's SDP answer passed cryptographic signature verification. */
  get authenticatedSdp(): boolean {
    return this._authenticatedSdp;
  }

  on(event: 'stateChange', listener: StateListener): this {
    if (event === 'stateChange') this.stateListeners.add(listener);
    return this;
  }

  off(event: 'stateChange', listener: StateListener): this {
    if (event === 'stateChange') this.stateListeners.delete(listener);
    return this;
  }

  send(data: Uint8Array): void {
    if (this._state !== ConnectionState.Open) {
      throw new Error(`cannot send in state ${this._state}`);
    }
    // Copy into an exact-size buffer: callers may hand us views.
    const copy = new Uint8Array(data.length);
    copy.set(data);
    this.dc.send(copy.buffer as ArrayBuffer);
  }

  // ── Lifecycle ───────────────────────────────────────────────

  get isOpen(): boolean {
    return this._state === ConnectionState.Open && this.dc.readyState === 'open';
  }

  close(): void {
    if (this._state === ConnectionState.Closed) return;
    this.setState(ConnectionState.Closed);
    if (this.pingTimer) clearInterval(this.pingTimer);
    try {
      this.dc.close();
    } catch { /* already closed */ }
    try {
      this.pc.close();
    } catch { /* already closed */ }
    this.signaling.close();
  }

  private fail(reason: string): void {
    if (this._state === ConnectionState.Closed) return;
    this.close();
    this.onClose(reason);
  }

  private setState(state: ConnectionState): void {
    if (this._state === state) return;
    this._state = state;
    for (const listener of this.stateListeners) listener(state);
  }

  private sendFrame(type: MessageType, payload: Uint8Array): void {
    this.messageId = (this.messageId + 1) & 0xffffffff;
    this.send(encodeFrame({ type, messageId: this.messageId, payload }));
  }

  private handleMessage(data: ArrayBuffer | string): void {
    const bytes =
      typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
    let frames: FramedMessage[];
    try {
      frames = this.decoder.feed(bytes);
    } catch (err) {
      this.fail(`frame decode error: ${String(err)}`);
      return;
    }
    for (const frame of frames) {
      if (frame.type === MessageType.Ping) {
        this.send(encodeFrame({ type: MessageType.Pong, messageId: frame.messageId, payload: frame.payload }));
      } else if (frame.type === MessageType.Pong) {
        this.awaitingPong = false;
        this.missedPongs = 0;
      } else {
        this.onFrame(frame);
      }
    }
  }

  private startKeepalive(): void {
    this.pingTimer = setInterval(() => {
      if (!this.isOpen) return;
      if (this.awaitingPong) {
        this.missedPongs++;
        if (this.missedPongs >= MAX_MISSED_PONGS) {
          this.fail('keepalive timeout');
          return;
        }
      }
      const payload = new Uint8Array(8);
      new DataView(payload.buffer).setBigUint64(0, BigInt(Date.now()));
      this.awaitingPong = true;
      this.sendFrame(MessageType.Ping, payload);
    }, PING_INTERVAL_MS);
  }
}

/**
 * Classify the selected ICE path from getStats(): 'relay' when either side of
 * the nominated candidate pair is a TURN relay candidate. Returns 'unknown'
 * when stats are unavailable (e.g. non-browser polyfills). Never surfaces
 * addresses or raw candidates.
 */
async function classifyConnectionPath(pc: RTCPeerConnection): Promise<ConnectionPathInfo['path']> {
  try {
    const stats = await pc.getStats();
    const byId = new Map<string, Record<string, unknown>>();
    stats.forEach((report: unknown, id: string) => byId.set(id, report as Record<string, unknown>));

    let selected: Record<string, unknown> | undefined;
    for (const report of byId.values()) {
      if (report.type !== 'candidate-pair') continue;
      if (report.selected === true || (report.nominated === true && report.state === 'succeeded')) {
        selected = report;
        break;
      }
    }
    // Firefox marks the pair via the transport's selectedCandidatePairId.
    if (!selected) {
      for (const report of byId.values()) {
        if (report.type === 'transport' && typeof report.selectedCandidatePairId === 'string') {
          selected = byId.get(report.selectedCandidatePairId);
          break;
        }
      }
    }
    if (!selected) return 'unknown';

    for (const key of ['localCandidateId', 'remoteCandidateId'] as const) {
      const candidateId = selected[key];
      if (typeof candidateId !== 'string') continue;
      if (byId.get(candidateId)?.candidateType === 'relay') return 'relay';
    }
    return 'direct';
  } catch {
    return 'unknown';
  }
}
