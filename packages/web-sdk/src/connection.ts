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
  CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1,
  ConnectionState,
  FrameDecoder,
  INTRO_AUTH_MAX_SKEW_MS,
  MessageType,
  NonceReplayGuard,
  encodeFrame,
  toPeerId,
  type ConnectionAuthEnvelope,
  type FramedMessage,
  type PeerId,
} from '@antseed/protocol';
import {
  createSdpReplayGuard,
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
  /**
   * Per-phase timeout (ms): applied once to the relay WebSocket upgrade and again to the WebRTC
   * signaling and DataChannel open. Defaults to 30_000.
   */
  connectTimeoutMs?: number;
  /** Timeout for local SDP offer creation and async offer/hello signing (ms). Defaults to 30_000. */
  setupTimeoutMs?: number;
  /**
   * STUN/TURN servers: bare `stun:`/`turn:` URL strings, or full
   * RTCIceServer entries when TURN credentials are needed.
   */
  iceServers?: (string | RTCIceServer)[];
  /** Pass 'relay' to force TURN-only paths (privacy: hides the client IP from the seller). */
  iceTransportPolicy?: RTCIceTransportPolicy;
  /**
   * Capabilities announced to sellers, in place of the defaults. Without
   * `payments.token-pricing-ext.v1` sellers refuse this client the services
   * with cache-write or long-context prices. `AntseedWebClient` announces it
   * only to a seller whose such prices it has discovered.
   */
  capabilities?: string[];
  /**
   * Expected seller peerId (40 hex chars) used to authenticate incoming SDP answers.
   * When set on `ClientOptions.connection`, also pins the client to this single seller.
   */
  sellerPeerId?: PeerId | string;
  /** Seller capability hints for this handshake. The signed-SDP flag requires a signed answer; the hint itself is not proof of seller support. */
  sellerCapabilities?: string[];
  /**
   * Require signed SDP answers (fail closed on unsigned or invalid signatures).
   * Automatically enforced whenever the seller advertises `transport.signed-sdp.v1`
   * or `requireSecureTransport` is true; defaults to rollout-compatible false otherwise.
   */
  requireSignedSdp?: boolean;
  /** Refuse unsigned SDP even if requireSignedSdp is false. */
  requireSecureTransport?: boolean;
  /**
   * Connection auth envelope version sent on the initial `hello` line:
   * `1` (default) interoperates with v1-hello sellers including ones that already
   * sign SDP answers; `2` binds `capabilities` into the hello signature.
   */
  helloAuthVersion?: 1 | 2;
  /** Shared replay guard for seller SDP auth nonces across reconnects. */
  replayGuard?: NonceReplayGuard;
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
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_SETUP_TIMEOUT_MS = 30_000;
const AUTH_DELIVERY_MARGIN_MS = 5_000;
const MAX_OUTGOING_AUTH_AGE_MS = INTRO_AUTH_MAX_SKEW_MS - AUTH_DELIVERY_MARGIN_MS;
const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
];
export const DEFAULT_CAPABILITIES: readonly string[] = [
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
  CONNECTION_CAPABILITY_SIGNED_SDP_V1,
  CONNECTION_CAPABILITY_TOKEN_PRICING_EXT_V1,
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

function assertAuthEnvelopeFresh(auth: ConnectionAuthEnvelope, label: string): void {
  const skewMs = Math.abs(Date.now() - auth.ts);
  if (skewMs > MAX_OUTGOING_AUTH_AGE_MS) {
    throw new Error(
      `signed ${label} expired before send (${skewMs}ms skew exceeds ${MAX_OUTGOING_AUTH_AGE_MS}ms budget)`,
    );
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(abortSignalError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      cb();
    };
    const onAbort = (): void => finish(() => reject(abortSignalError(signal)));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (err: unknown) => finish(() => reject(err)),
    );
  });
}

type StateListener = (state: ConnectionState) => void;
type CandidateSignal = Extract<SignalingMessage, { type: 'candidate' }>;

function wireIncomingSignaling(
  activeSignaling: SignalingSocket,
  handlers: {
    applyMessage: (msg: SignalingMessage) => Promise<void>;
    failConnect: (err: Error) => void;
    isSignalingDone: () => boolean;
    signal: AbortSignal;
  },
): void {
  const { applyMessage, failConnect, isSignalingDone, signal } = handlers;
  // Serialize application: the answer and trickled candidates can arrive in
  // one WebSocket frame, and addIceCandidate before setRemoteDescription
  // settles throws InvalidStateError.
  let applyQueue: Promise<void> = Promise.resolve();
  activeSignaling.onMessage = (msg) => {
    applyQueue = applyQueue
      .then(async () => {
        if (signal.aborted || isSignalingDone()) return;
        await applyMessage(msg);
      })
      .catch((err: unknown) => {
        failConnect(err instanceof Error ? err : new Error(`signaling apply failed: ${String(err)}`));
      });
  };
  activeSignaling.onRefused = (reason) => {
    applyQueue = applyQueue.then(() => {
      if (signal.aborted || isSignalingDone()) return;
      failConnect(new Error(reason));
    });
  };
  activeSignaling.onClose = (reason) => {
    void applyQueue.finally(() => {
      if (!isSignalingDone()) {
        failConnect(new Error(`signaling closed: ${reason}`));
      }
    });
  };
}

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
    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const setupTimeoutMs = options.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS;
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

    const callerSignal = options.signal;
    if (callerSignal?.aborted) {
      throw abortSignalError(callerSignal);
    }
    if (!Number.isFinite(setupTimeoutMs) || setupTimeoutMs <= 0) {
      throw new Error(`setupTimeoutMs must be a positive number, got ${setupTimeoutMs}`);
    }
    if (!Number.isFinite(connectTimeoutMs) || connectTimeoutMs <= 0) {
      throw new Error(`connection timeout after ${connectTimeoutMs}ms`);
    }

    const replayGuard = options.replayGuard ?? createSdpReplayGuard();
    const capabilities = options.capabilities ? [...options.capabilities] : [...DEFAULT_CAPABILITIES];
    const useV2Hello = options.helloAuthVersion === 2;

    const connectController = new AbortController();
    const signal = connectController.signal;
    const forwardCallerAbort = (): void => {
      connectController.abort(abortSignalError(callerSignal!));
    };

    let pc: RTCPeerConnection | null = null;
    let dc: RTCDataChannel | null = null;
    let signaling: SignalingSocket | null = null;
    let conn: SellerConnection | null = null;
    let failActiveConnect: ((err: Error) => void) | null = null;
    const onAbort = (): void => {
      if (failActiveConnect) {
        failActiveConnect(abortSignalError(signal));
      } else {
        try {
          dc?.close();
        } catch { /* already closed */ }
        try {
          pc?.close();
        } catch { /* already closed */ }
        signaling?.close();
      }
    };
    let setupTimer: ReturnType<typeof setTimeout> | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    const restartConnectTimer = (): void => {
      if (connectTimer !== null) clearTimeout(connectTimer);
      connectTimer = setTimeout(() => {
        connectController.abort(new Error(`connection timeout after ${connectTimeoutMs}ms`));
      }, connectTimeoutMs);
    };

    try {
      callerSignal?.addEventListener('abort', forwardCallerAbort, { once: true });
      signal.addEventListener('abort', onAbort, { once: true });
      setupTimer = setTimeout(() => {
        connectController.abort(new Error(`connection setup timeout after ${setupTimeoutMs}ms`));
      }, setupTimeoutMs);
      // Prepare and sign both the local SDP offer and hello before opening the signaling
      // bridge so slow async signers never burn the seller's initial-line timer or WebRTC budget.
      const activePc = new env.RTCPeerConnection({
        iceServers: (options.iceServers ?? DEFAULT_ICE_SERVERS).map((server) =>
          typeof server === 'string' ? { urls: server } : server,
        ),
        ...(options.iceTransportPolicy ? { iceTransportPolicy: options.iceTransportPolicy } : {}),
      });
      pc = activePc;
      const activeDc = activePc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
      activeDc.binaryType = 'arraybuffer';
      dc = activeDc;

      let offerSent = false;
      const pendingLocalCandidates: CandidateSignal[] = [];
      let isSignalingDone = (): boolean => signal.aborted;
      activePc.onicecandidate = (event) => {
        if (signal.aborted || isSignalingDone() || !event.candidate?.candidate) return;
        const candidateMsg: CandidateSignal = {
          type: 'candidate',
          candidate: event.candidate.candidate,
          mid: event.candidate.sdpMid ?? '0',
        };
        if (!offerSent || !signaling) {
          pendingLocalCandidates.push(candidateMsg);
          return;
        }
        signaling.sendSignal(candidateMsg);
      };
      activePc.onconnectionstatechange = () => {
        if (!signal.aborted && (activePc.connectionState === 'failed' || activePc.connectionState === 'closed')) {
          connectController.abort(new Error(`peer connection ${activePc.connectionState}`));
        }
      };
      activeDc.onerror = (event) => {
        if (!signal.aborted) {
          connectController.abort(new Error(`datachannel error: ${String((event as ErrorEvent).message ?? event)}`));
        }
      };
      activeDc.onclose = () => {
        if (!signal.aborted) {
          connectController.abort(new Error('datachannel closed before handshake completed'));
        }
      };

      const offer = await raceWithAbort(activePc.createOffer(), signal);
      if (signal.aborted) throw abortSignalError(signal);
      const offerSdp = offer.sdp ?? '';
      const offerAuth = await raceWithAbort(buildSdpAuthEnvelope(signer, 'offer', offerSdp), signal);
      if (signal.aborted) throw abortSignalError(signal);
      // Hello version is negotiated independently from signed-SDP enforcement so v1-hello
      // sellers that already advertise `transport.signed-sdp.v1` and sign answers interoperate.
      const hello = await raceWithAbort(
        useV2Hello
          ? buildHelloEnvelope(signer, capabilities)
          : buildHelloEnvelope(signer),
        signal,
      );
      if (signal.aborted) throw abortSignalError(signal);
      await raceWithAbort(activePc.setLocalDescription(offer), signal);
      if (signal.aborted) throw abortSignalError(signal);
      // Don't open a relay bridge for envelopes that already expired during local setup.
      assertAuthEnvelopeFresh(hello, 'hello');
      assertAuthEnvelopeFresh(offerAuth, 'SDP offer');

      clearTimeout(setupTimer);
      setupTimer = null;
      // connectTimeoutMs is a per-phase budget: one window for the relay WebSocket upgrade,
      // then a fresh window for WebRTC negotiation. Local setup has its own setupTimeoutMs.
      restartConnectTimer();

      const activeSignaling = await SignalingSocket.connect(relayBridgeUrl, env.WebSocket, signal);
      signaling = activeSignaling;
      if (signal.aborted) {
        activeSignaling.close();
        throw abortSignalError(signal);
      }
      if (activeSignaling.isClosed) {
        throw new Error(`signaling closed: ${activeSignaling.closeReason ?? ''}`.trim());
      }
      // Check again right before sending: the relay upgrade can outlast the envelope window.
      assertAuthEnvelopeFresh(hello, 'hello');
      assertAuthEnvelopeFresh(offerAuth, 'SDP offer');
      restartConnectTimer();

      const activeConn = new SellerConnection(activePc, activeDc, activeSignaling);
      conn = activeConn;

      let earlyError: Error | null = null;
      let dataChannelOpen = false;
      let finalAnswerApplied = false;
      let allRemoteSdpVerified = true;
      let connectCompleted = false;
      let resolveConnect: (() => void) | null = null;
      let rejectConnect: ((err: Error) => void) | null = null;
      isSignalingDone = (): boolean =>
        connectCompleted || activeConn.state === ConnectionState.Closed;
      const failConnect = (err: Error): void => {
        if (isSignalingDone()) return;
        earlyError ??= err;
        activeConn.fail(err.message);
        rejectConnect?.(err);
        if (!signal.aborted) {
          connectController.abort(err);
        }
      };
      failActiveConnect = failConnect;

      const tryCompleteConnect = (): void => {
        if (isSignalingDone() || signal.aborted) return;
        if (!dataChannelOpen || !finalAnswerApplied) return;
        if (requireSignedSdp && !activeConn.authenticatedSdp) {
          failConnect(new Error(`Seller ${expectedSellerPeerId ?? 'unknown'} opened channel without verified SDP`));
          return;
        }
        // Transition synchronously, install post-open handlers, and detach signaling/connect
        // handlers only once BOTH the DataChannel is open AND a final SDP answer is installed.
        connectCompleted = true;
        activeConn.activateDataChannel();
        rejectConnect = null;
        resolveConnect?.();
      };

      activeDc.onopen = () => {
        dataChannelOpen = true;
        tryCompleteConnect();
      };
      activeDc.onerror = (event) => {
        failConnect(new Error(`datachannel error: ${String((event as ErrorEvent).message ?? event)}`));
      };
      activeDc.onclose = () => {
        if (!connectCompleted) {
          failConnect(new Error('datachannel closed before handshake completed'));
        }
      };
      activePc.onconnectionstatechange = () => {
        if (activePc.connectionState === 'failed' || activePc.connectionState === 'closed') {
          failConnect(earlyError ?? new Error(`peer connection ${activePc.connectionState}`));
        }
      };

      const applyRemoteSdp = async (msg: Extract<SignalingMessage, { type: 'sdp' }>): Promise<void> => {
        if (finalAnswerApplied) {
          failConnect(new Error('unexpected sdp after final answer'));
          return;
        }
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
          if (signal.aborted || isSignalingDone()) return;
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
        if (signal.aborted || isSignalingDone()) return;
        await activePc.setRemoteDescription({
          type: msg.descriptionType,
          sdp: msg.sdp,
        });
        if (signal.aborted || isSignalingDone()) return;
        allRemoteSdpVerified = allRemoteSdpVerified && verifiedForThisSdp;
        if (msg.descriptionType === 'answer') {
          // Authenticated only if every applied SDP (including any pranswer) was verified.
          activeConn._authenticatedSdp = allRemoteSdpVerified;
          finalAnswerApplied = true;
          tryCompleteConnect();
        }
      };

      wireIncomingSignaling(activeSignaling, {
        applyMessage: async (msg) => {
          if (msg.type === 'sdp') {
            await applyRemoteSdp(msg);
          } else if (msg.type === 'candidate') {
            if (typeof msg.candidate !== 'string' || typeof msg.mid !== 'string') {
              failConnect(new Error('malformed candidate signaling message'));
              return;
            }
            await activePc.addIceCandidate({ candidate: msg.candidate, sdpMid: msg.mid });
          }
        },
        failConnect,
        isSignalingDone,
        signal,
      });

      activeSignaling.sendHello({
        type: 'hello',
        auth: hello,
        capabilities,
      });
      activeSignaling.sendSignal({
        type: 'sdp',
        sdp: offerSdp,
        descriptionType: 'offer',
        auth: offerAuth,
      });
      offerSent = true;
      for (const candidateMsg of pendingLocalCandidates.splice(0)) {
        if (signal.aborted || isSignalingDone()) break;
        activeSignaling.sendSignal(candidateMsg);
      }

      await new Promise<void>((resolve, reject) => {
        if (earlyError) {
          reject(earlyError);
          return;
        }
        if (signal.aborted) {
          reject(abortSignalError(signal));
          return;
        }
        if (connectCompleted) {
          resolve();
          return;
        }
        resolveConnect = resolve;
        rejectConnect = reject;
      });

      activeConn.startKeepalive();

      if (options.onConnectionInfo) {
        const report = options.onConnectionInfo;
        void classifyConnectionPath(activePc).then((path) => report({ path })).catch(() => {});
      }

      // The bridge is only needed for signaling; free the relay slot (it counts
      // against the per-IP cap). The seller keeps the session alive — its
      // signaling-close handler only tears down connections still connecting.
      // There is no re-signaling/ICE-restart path that would need it later.
      activeSignaling.close();
      return activeConn;
    } catch (error) {
      if (!connectController.signal.aborted) {
        connectController.abort(error);
      }
      if (conn) {
        conn.close();
      } else {
        try {
          dc?.close();
        } catch { /* already closed */ }
        try {
          pc?.close();
        } catch { /* already closed */ }
        signaling?.close();
      }
      throw error;
    } finally {
      if (setupTimer !== null) clearTimeout(setupTimer);
      if (connectTimer !== null) clearTimeout(connectTimer);
      callerSignal?.removeEventListener('abort', forwardCallerAbort);
      signal.removeEventListener('abort', onAbort);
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

  private activateDataChannel(): void {
    this.setState(ConnectionState.Open);
    this.dc.onopen = null;
    this.dc.onmessage = (event) => this.handleMessage(event.data as ArrayBuffer | string);
    this.dc.onclose = () => this.fail('datachannel closed');
    this.dc.onerror = (event) => this.fail(`datachannel error: ${String((event as ErrorEvent).message ?? event)}`);
    this.pc.onicecandidate = null;
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === 'failed' || this.pc.connectionState === 'closed') {
        this.fail(`peer connection ${this.pc.connectionState}`);
      }
    };
    this.signaling.onMessage = () => {};
    this.signaling.onRefused = () => {};
    this.signaling.onClose = () => {};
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
    if (this._state !== ConnectionState.Open) return;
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
      if (this._state !== ConnectionState.Open) return;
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
    if (this._state !== ConnectionState.Open) return;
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
