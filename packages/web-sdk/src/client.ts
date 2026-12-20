/**
 * High-level browser buyer built on the SHARED buyer machinery from
 * @antseed/buyer-core — the same BuyerRequestHandler / BuyerPaymentManager /
 * BuyerPaymentNegotiator stack the node buyer proxy runs, wired to a WebRTC
 * transport and an injectable channel store. `create()` supplies durable
 * browser persistence; the public constructor retains the in-memory default.
 */

import { Contract, type AbstractSigner } from 'ethers';
import {
  BuyerPaymentManager,
  BuyerPaymentNegotiator,
  BuyerRequestHandler,
  CHANNEL_ROLE,
  CHANNEL_STATUS,
  ChannelsClient,
  DepositsClient,
  PaymentMux,
  ProxyMux,
  SellerAddressResolver,
  VerificationMux,
  type BuyerConnection,
  type BuyerChannelStore,
  type BuyerIdentity,
  type BuyerPeerView,
  type BuyerSigner,
  type StoredChannel,
} from '@antseed/buyer-core';
import {
  CONNECTION_CAPABILITY_SIGNED_SDP_V1,
  MessageType,
  mergeProviderAnnouncements,
  toPeerId,
  type CloseChannelResultPayload,
  type PeerMetadata,
  type PeerId,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
} from '@antseed/protocol';
import {
  SellerConnection,
  mergeSellerCapabilities,
  requiresSignedSdp,
  type ConnectionOptions,
  type RtcEnvironment,
} from './connection.js';
import { IndexedDbChannelStore, MemoryChannelStore } from './channel-store.js';
import { SdpNonceReplayGuard, signerFromPrivateKey } from './identity.js';
import { SignalingConnectError, abortSignalError } from './signaling.js';
import { BuyerTabLock, type WebLockManagerLike } from './tab-lock.js';

export interface SellerSummary extends BuyerPeerView {
  displayName?: string;
  publicAddress?: string;
  sellerContract?: string;
  metadata?: PeerMetadata;
}

export interface WebPaymentConfig {
  chainId: number;
  channelsContractAddress: string;
  depositsContractAddress: string;
  usdcAddress: string;
  /** RPC endpoint for read-only deposit/channel checks. Empty disables them. */
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  maxPerRequestUsdc?: bigint;
  maxReserveAmountUsdc?: bigint;
  defaultAuthDurationSecs?: number;
  costToleranceMultiplier?: number;
}

export interface ClientOptions {
  /** Relay base URL, e.g. https://relay.antseed.com */
  relayUrl: string;
  /**
   * Buyer hot-wallet key, or any ethers AbstractSigner exposing its address
   * as a property (Wallet, JsonRpcSigner, custom non-extractable-key
   * signers). The peerId is its EVM address. Note: the payment stack signs a
   * SpendingAuth per request, so signers that prompt per signature (browser
   * extension wallets) are impractical for chat-style traffic.
   */
  privateKey?: string;
  wallet?: BuyerSigner;
  /** Defaults to Base mainnet (chain 8453). */
  payment?: Partial<WebPaymentConfig>;
  connection?: ConnectionOptions;
  requestTimeoutMs?: number;
  /** Receives asynchronous transport/protocol failures before the session closes. */
  onError?: (error: Error, context: { sellerPeerId: PeerId }) => void;
  /** Receives background IndexedDB failures as soon as a queued write fails. */
  onPersistenceError?: (error: Error) => void;
  /** Reject non-empty DHT snapshots older than this. Defaults to 15 minutes. */
  maxSellerSnapshotAgeMs?: number;
  /** Override RTCPeerConnection/WebSocket (browser globals by default). */
  env?: Partial<RtcEnvironment>;
  /**
   * Pre-opened custom channel store. The public constructor defaults to a
   * fresh in-memory store; production browser apps should prefer `create()`
   * so signed authorizations are durably committed before transmission and
   * signing is serialized across tabs.
   */
  channelStore?: BuyerChannelStore;
  /** Durable browser storage and cross-tab coordination options. */
  persistence?: {
    databaseName?: string;
    indexedDB?: IDBFactory;
    locks?: WebLockManagerLike;
    /** Wait for the other tab to release the buyer instead of failing fast. */
    waitForLock?: boolean;
  };
  /** Override the on-chain read clients (tests, custom RPC stacks). */
  depositsClient?: DepositsClient | null;
  channelsClient?: ChannelsClient | null;
}

export interface RequestInput {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
  /** Selects the provider on the seller (x-antseed-provider). */
  provider?: string;
}

export interface StreamCallbacks {
  onChunk?: (data: Uint8Array, done: boolean) => void;
}

// Base mainnet defaults (see packages/node/src/payments/chain-config.ts).
const BASE_MAINNET: WebPaymentConfig = {
  chainId: 8453,
  channelsContractAddress: '0xBA66d3b4fbCf472F6F11D6F9F96aaCE96516F09d',
  depositsContractAddress: '0x0F7a3a8f4Da01637d1202bb5443fcF7F88F99fD2',
  usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  rpcUrl: 'https://base.publicnode.com',
};

// Stay under the ~256 KiB SCTP message ceiling browsers negotiate with
// libdatachannel sellers; the shared mux default (512 KiB) assumes node peers.
const BROWSER_UPLOAD_THRESHOLD_BYTES = 192 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const REPLACEMENT_BRIDGE_RETRY_DELAYS_MS = [25, 50, 100, 150, 200, 250] as const;

function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortSignalError(signal));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortSignalError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function peerCapabilitiesOf(peer: Pick<BuyerPeerView, 'capabilities' | 'metadata'>): string[] | undefined {
  return mergeSellerCapabilities(peer.capabilities, peer.metadata?.capabilities);
}

interface SessionWiring {
  conn: SellerConnection;
  proxyMux: ProxyMux;
  verificationMux: VerificationMux;
}

interface PendingSessionState {
  cancelReason: 'superseded' | 'disconnected' | null;
  supersededBy: PendingSession | null;
  published: SessionWiring | null;
}

interface PendingSession {
  promise: Promise<SessionWiring>;
  enforcedSignedSdp: boolean;
  controller: AbortController;
  state: PendingSessionState;
}

export class AntseedWebClient {
  private readonly identity: BuyerIdentity;
  private readonly env: RtcEnvironment;
  private readonly payment: WebPaymentConfig;
  private readonly store: BuyerChannelStore;
  private readonly channelsClient: ChannelsClient | null;
  private readonly handler: BuyerRequestHandler;
  readonly negotiator: BuyerPaymentNegotiator;
  private readonly sessions = new Map<PeerId, SessionWiring>();
  private readonly sessionsByConn = new WeakMap<BuyerConnection, SessionWiring>();
  private readonly sessionPromises = new Map<PeerId, PendingSession>();
  private readonly signedSdpPeers = new Set<PeerId>();
  private readonly sdpReplayGuard = new SdpNonceReplayGuard();
  private closed = false;

  constructor(
    private readonly options: ClientOptions,
    private readonly tabLock?: BuyerTabLock,
  ) {
    const wallet = resolveWallet(options);
    this.identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), wallet };
    this.store = options.channelStore ?? new MemoryChannelStore();

    const globalRtc = (globalThis as Record<string, unknown>).RTCPeerConnection as
      | typeof RTCPeerConnection
      | undefined;
    const globalWs = (globalThis as Record<string, unknown>).WebSocket as
      | RtcEnvironment['WebSocket']
      | undefined;
    const RTCPeerConnectionImpl = options.env?.RTCPeerConnection ?? globalRtc;
    const WebSocketImpl = options.env?.WebSocket ?? globalWs;
    if (!RTCPeerConnectionImpl || !WebSocketImpl) {
      throw new Error('RTCPeerConnection/WebSocket unavailable — pass them via options.env');
    }
    this.env = { RTCPeerConnection: RTCPeerConnectionImpl, WebSocket: WebSocketImpl };
    this.payment = { ...BASE_MAINNET, ...options.payment };

    let depositsClient: DepositsClient | null = null;
    if (options.depositsClient !== undefined) {
      depositsClient = options.depositsClient;
    } else if (this.payment.rpcUrl) {
      depositsClient = new DepositsClient({
        rpcUrl: this.payment.rpcUrl,
        ...(this.payment.fallbackRpcUrls ? { fallbackRpcUrls: this.payment.fallbackRpcUrls } : {}),
        contractAddress: this.payment.depositsContractAddress,
        usdcAddress: this.payment.usdcAddress,
        evmChainId: this.payment.chainId,
      });
    }

    let channelsClient: ChannelsClient | null = null;
    if (options.channelsClient !== undefined) {
      channelsClient = options.channelsClient;
    } else if (this.payment.rpcUrl) {
      channelsClient = new ChannelsClient({
        rpcUrl: this.payment.rpcUrl,
        ...(this.payment.fallbackRpcUrls ? { fallbackRpcUrls: this.payment.fallbackRpcUrls } : {}),
        contractAddress: this.payment.channelsContractAddress,
        evmChainId: this.payment.chainId,
      });
    }
    this.channelsClient = channelsClient;

    const sellerAddressResolver = channelsClient
      ? new SellerAddressResolver({
          isOperator: async (sellerContract, peerAddress) => {
            const contract = new Contract(
              sellerContract,
              ['function isOperator(address) view returns (bool)'],
              channelsClient.provider,
            );
            return contract.getFunction('isOperator')(peerAddress) as Promise<boolean>;
          },
        })
      : undefined;

    const bpm = new BuyerPaymentManager(
      this.identity,
      {
        rpcUrl: this.payment.rpcUrl,
        ...(this.payment.fallbackRpcUrls ? { fallbackRpcUrls: this.payment.fallbackRpcUrls } : {}),
        depositsContractAddress: this.payment.depositsContractAddress,
        channelsContractAddress: this.payment.channelsContractAddress,
        usdcAddress: this.payment.usdcAddress,
        identityRegistryAddress: '0x0000000000000000000000000000000000000000',
        chainId: this.payment.chainId,
        defaultAuthDurationSecs: this.payment.defaultAuthDurationSecs ?? 900,
        maxPerRequestUsdc: this.payment.maxPerRequestUsdc ?? 500_000n,
        maxReserveAmountUsdc: this.payment.maxReserveAmountUsdc ?? 1_000_000n,
        ...(this.payment.costToleranceMultiplier !== undefined
          ? { costToleranceMultiplier: this.payment.costToleranceMultiplier }
          : {}),
        dataDir: '',
      },
      this.store,
      sellerAddressResolver,
    );

    this.negotiator = new BuyerPaymentNegotiator(
      this.identity,
      bpm,
      depositsClient,
      channelsClient,
      this.store,
      {},
      { emit: () => true },
      sellerAddressResolver,
    );

    this.handler = new BuyerRequestHandler(
      { ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}) },
      {
        localPeerId: this.identity.peerId,
        negotiator: this.negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: (peer) => this.requireSession(peer.peerId, peerCapabilitiesOf(peer)).then((s) => s.conn),
        getMux: (peerId, conn) => {
          const wiring = this.sessionsByConn.get(conn);
          if (!wiring) throw new Error(`No session mux bound for peer ${peerId}`);
          return wiring.proxyMux;
        },
        getVerificationMux: (peerId, conn) => {
          const wiring = this.sessionsByConn.get(conn);
          if (!wiring) throw new Error(`No verification mux bound for peer ${peerId}`);
          return wiring.verificationMux;
        },
        registerPaymentMux: () => {},
      },
    );
  }

  /**
   * Open a production browser client. This acquires the identity-wide tab lock
   * and hydrates IndexedDB before BuyerPaymentManager is constructed.
   */
  static async create(options: ClientOptions): Promise<AntseedWebClient> {
    const wallet = resolveWallet(options);
    const payment = { ...BASE_MAINNET, ...options.payment };
    const locks = options.persistence?.locks
      ?? (globalThis.navigator as Navigator & { locks?: WebLockManagerLike } | undefined)?.locks;
    if (!locks) {
      throw new Error('Web Locks API unavailable — paid browser operation is disabled');
    }

    const scope = [
      payment.chainId,
      payment.channelsContractAddress.toLowerCase(),
      wallet.address.toLowerCase(),
    ].join(':');
    const tabLock = await BuyerTabLock.acquire(`antseed:buyer:${scope}`, locks, {
      wait: options.persistence?.waitForLock ?? false,
    });

    try {
      const store = options.channelStore ?? await IndexedDbChannelStore.open({
        databaseName: options.persistence?.databaseName ?? `antseed-web-sdk:${scope}`,
        ...(options.persistence?.indexedDB ? { indexedDB: options.persistence.indexedDB } : {}),
        ...(options.onPersistenceError ? { onWriteError: options.onPersistenceError } : {}),
      });
      const { privateKey: _privateKey, ...safeOptions } = options;
      return new AntseedWebClient({ ...safeOptions, wallet, channelStore: store }, tabLock);
    } catch (error) {
      await tabLock.release();
      throw error;
    }
  }

  /**
   * In-memory client for tests and free interoperability experiments. Paid
   * applications must use `create()` so reload recovery and tab exclusion are
   * active.
   */
  static ephemeral(options: ClientOptions): AntseedWebClient {
    return new AntseedWebClient({ ...options, channelStore: options.channelStore ?? new MemoryChannelStore() });
  }

  get peerId(): PeerId {
    return this.identity.peerId;
  }

  async sellers(): Promise<SellerSummary[]> {
    const res = await fetch(`${this.options.relayUrl.replace(/\/$/, '')}/sellers`);
    if (!res.ok) throw new Error(`relay /sellers failed: ${res.status}`);
    const body = (await res.json()) as {
      peers: PeerMetadata[];
      static: { peerId: string; host: string; port: number }[];
      updatedAt: string;
    };
    let useDiscoveredPeers = body.peers.length > 0;
    if (useDiscoveredPeers) {
      const updatedAt = Date.parse(body.updatedAt);
      const maxAge = this.options.maxSellerSnapshotAgeMs ?? 15 * 60_000;
      if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > maxAge) {
        if (body.static.length === 0) throw new Error('relay seller snapshot is stale');
        useDiscoveredPeers = false;
      }
    }
    const byId = new Map<string, SellerSummary>();
    for (const entry of body.static) {
      const peerId = toPeerId(entry.peerId.toLowerCase());
      byId.set(peerId, { peerId, providers: [], publicAddress: `${entry.host}:${entry.port}` });
    }
    if (useDiscoveredPeers) {
      for (const metadata of body.peers) {
        const peer = sellerSummaryFromMetadata(metadata);
        byId.set(peer.peerId, peer);
      }
    }
    return [...byId.values()];
  }

  /** Connect to a seller. `peer` extras (pricing, metadata) improve cost validation. */
  async connect(
    seller: string | SellerSummary,
    peer: Partial<BuyerPeerView> = {},
  ): Promise<SellerSession> {
    this.assertOpen();
    const sellerPeerId = typeof seller === 'string' ? seller : seller.peerId;
    const peerId = toPeerId(sellerPeerId.toLowerCase());
    const sellerView = typeof seller === 'string'
      ? {}
      : seller as unknown as Partial<BuyerPeerView>;
    const mergedCapabilities = mergeSellerCapabilities(
      peerCapabilitiesOf(sellerView),
      peerCapabilitiesOf(peer),
    );
    const peerView: BuyerPeerView = {
      ...sellerView,
      ...peer,
      peerId,
      ...(mergedCapabilities ? { capabilities: mergedCapabilities } : {}),
    };
    await this.requireSession(peerId, mergedCapabilities);
    return new SellerSession(this, peerView);
  }

  private effectivePolicyForPeer(
    peerId: PeerId,
    sellerCapabilities?: string[],
  ): { effectiveCapabilities: string[] | undefined; needSignedSdp: boolean; trustedStrict: boolean } {
    const trustedStrict = this.signedSdpPeers.has(peerId) || requiresSignedSdp(this.options.connection);
    const peerCapabilities = this.signedSdpPeers.has(peerId)
      ? mergeSellerCapabilities(sellerCapabilities, [CONNECTION_CAPABILITY_SIGNED_SDP_V1])
      : sellerCapabilities;
    const effectiveCapabilities = mergeSellerCapabilities(
      this.options.connection?.sellerCapabilities,
      peerCapabilities,
    );
    return {
      effectiveCapabilities,
      needSignedSdp: trustedStrict || requiresSignedSdp(undefined, effectiveCapabilities),
      trustedStrict,
    };
  }

  /** @internal */
  async requireSession(peerId: PeerId, sellerCapabilities?: string[]): Promise<SessionWiring> {
    this.assertOpen();
    const { effectiveCapabilities, needSignedSdp, trustedStrict } = this.effectivePolicyForPeer(
      peerId,
      sellerCapabilities,
    );

    const existing = this.sessions.get(peerId);
    if (existing) {
      if (existing.conn.isOpen && (!needSignedSdp || existing.conn.authenticatedSdp)) {
        return existing;
      }
      // Close dead sessions immediately; close an active open unsigned session upfront only when
      // strict policy comes from a trusted source so unverified relay claims cannot disrupt it.
      if (!existing.conn.isOpen || trustedStrict) {
        existing.conn.close();
        this.dropSession(peerId);
      }
    }

    const pending = this.sessionPromises.get(peerId);
    if (pending && (!needSignedSdp || pending.enforcedSignedSdp)) {
      return pending.promise;
    }

    // Cancel any superseded legacy handshake BEFORE opening its signed replacement so a
    // delayed legacy hello can never arrive second and cause the seller to drop the signed session.
    if (pending) {
      pending.state.cancelReason = 'superseded';
      pending.controller.abort(new Error('session superseded by stricter transport policy'));
    }

    const controller = new AbortController();
    const attemptState: PendingSessionState = { cancelReason: null, supersededBy: null, published: null };
    const retryBusyBridge = pending !== undefined || existing !== undefined;
    const opening = this.openSession(
      peerId,
      effectiveCapabilities,
      needSignedSdp,
      controller,
      attemptState,
      retryBusyBridge,
    );
    const nextPending: PendingSession = {
      promise: opening,
      enforcedSignedSdp: needSignedSdp,
      controller,
      state: attemptState,
    };
    if (pending) {
      pending.state.supersededBy = nextPending;
    }
    this.sessionPromises.set(peerId, nextPending);
    try {
      return await opening;
    } finally {
      if (this.sessionPromises.get(peerId)?.controller === controller) {
        this.sessionPromises.delete(peerId);
      }
    }
  }

  private async openSession(
    peerId: PeerId,
    sellerCapabilities: string[] | undefined,
    enforcedSignedSdp: boolean,
    controller: AbortController,
    attemptState: PendingSessionState,
    retryBusyBridge: boolean,
  ): Promise<SessionWiring> {
    const followReplacement = (): Promise<SessionWiring> | null => {
      if (this.closed || attemptState.cancelReason !== 'superseded') return null;
      const replacement = attemptState.supersededBy;
      if (!replacement || replacement.state.cancelReason === 'disconnected') return null;
      const strictRequired = enforcedSignedSdp
        || this.effectivePolicyForPeer(peerId, sellerCapabilities).needSignedSdp;
      const currentPending = this.sessionPromises.get(peerId);
      if (
        currentPending === replacement
        && (!strictRequired || currentPending.enforcedSignedSdp)
      ) {
        return currentPending.promise;
      }
      const live = this.sessions.get(peerId);
      if (
        live
        && live === replacement.state.published
        && live.conn.isOpen
        && (!strictRequired || live.conn.authenticatedSdp)
      ) {
        return Promise.resolve(live);
      }
      return null;
    };

    const configuredSignal = this.options.connection?.signal;
    const forwardAbort = (): void => {
      controller.abort(configuredSignal?.reason);
    };
    if (configuredSignal) {
      if (configuredSignal.aborted) {
        controller.abort(configuredSignal.reason);
      } else {
        configuredSignal.addEventListener('abort', forwardAbort, { once: true });
      }
    }

    const bridgeUrl = `${this.options.relayUrl.replace(/\/$/, '').replace(/^http/, 'ws')}/bridge/${peerId}`;
    const totalTimeoutMs = this.options.connection?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const deadlineMs = Date.now() + totalTimeoutMs;
    let conn!: SellerConnection;
    try {
      for (let retry = 0; ; retry++) {
        const attemptTimeoutMs = retry === 0
          ? this.options.connection?.connectTimeoutMs
          : Math.max(1, deadlineMs - Date.now());
        try {
          conn = await SellerConnection.connect(bridgeUrl, this.identity.wallet, this.env, {
            ...this.options.connection,
            ...(attemptTimeoutMs !== undefined ? { connectTimeoutMs: attemptTimeoutMs } : {}),
            sellerPeerId: peerId,
            replayGuard: this.options.connection?.replayGuard ?? this.sdpReplayGuard,
            signal: controller.signal,
            ...(sellerCapabilities ? { sellerCapabilities } : {}),
          });
          break;
        } catch (error) {
          const retryDelayMs = retryBusyBridge ? REPLACEMENT_BRIDGE_RETRY_DELAYS_MS[retry] : undefined;
          const canRetry = retryDelayMs !== undefined
            && !this.closed
            && !controller.signal.aborted
            && attemptState.cancelReason === null
            && error instanceof SignalingConnectError
            && error.retryable;
          const timeLeftMs = deadlineMs - Date.now();
          if (!canRetry || timeLeftMs <= 0) {
            throw error;
          }
          await delayWithAbort(Math.min(retryDelayMs, timeLeftMs), controller.signal);
          if (deadlineMs - Date.now() <= 0) {
            throw error;
          }
        }
      }
    } catch (error) {
      // A superseded legacy handshake is cancelled (or closed by the seller) when a stricter
      // concurrent connect arrives; let the caller follow the replacement instead of failing.
      if (!this.closed && attemptState.cancelReason === 'superseded') {
        const replacement = followReplacement();
        if (replacement) return replacement;
      }
      throw error;
    } finally {
      configuredSignal?.removeEventListener('abort', forwardAbort);
    }
    if (this.closed) {
      conn.close();
      throw new Error('AntseedWebClient is closed');
    }
    if (attemptState.cancelReason === 'disconnected') {
      conn.close();
      throw abortSignalError(controller.signal);
    }
    // Never let a superseded legacy handshake clobber a stricter in-flight or live session.
    if (this.sessionPromises.get(peerId)?.controller !== controller) {
      conn.close();
      const replacement = followReplacement();
      if (replacement) return replacement;
      throw new Error('session superseded by stricter transport policy');
    }
    if (controller.signal.aborted) {
      conn.close();
      throw abortSignalError(controller.signal);
    }
    // Re-evaluate per-peer policy before publishing in case policy upgraded while in flight.
    const { needSignedSdp: currentNeedSignedSdp } = this.effectivePolicyForPeer(peerId, sellerCapabilities);
    if (currentNeedSignedSdp && !conn.authenticatedSdp) {
      conn.close();
      const replacement = followReplacement();
      if (replacement) return replacement;
      throw new Error(`Seller ${peerId} requires signed SDP`);
    }
    // Pin signed-SDP enforcement for this seller only after cryptographic answer verification.
    if (conn.authenticatedSdp) {
      this.signedSdpPeers.add(peerId);
    }
    // Retire any preserved incumbent unsigned session only after the verified replacement opens.
    const incumbent = this.sessions.get(peerId);
    if (incumbent) {
      incumbent.conn.close();
      this.dropSession(peerId);
    }
    const proxyMux = new ProxyMux(conn, { uploadThresholdBytes: BROWSER_UPLOAD_THRESHOLD_BYTES });
    const verificationMux = new VerificationMux(conn);
    const paymentMux: PaymentMux = this.negotiator.getOrCreatePaymentMux(peerId, conn as BuyerConnection);

    const wiring: SessionWiring = { conn, proxyMux, verificationMux };
    this.sessionsByConn.set(conn, wiring);
    conn.onFrame = (frame) => {
      if (this.sessions.get(peerId) !== wiring) return;
      if (frame.type === MessageType.Ping || frame.type === MessageType.Pong) return;
      const handled = PaymentMux.isPaymentMessage(frame.type)
        ? paymentMux.handleFrame(frame)
        : VerificationMux.isVerificationMessage(frame.type)
          ? verificationMux.handleFrame(frame)
          : proxyMux.handleFrame(frame);
      void handled.catch((error: unknown) => this.failSession(peerId, error, wiring));
    };
    conn.onClose = () => {
      if (this.sessions.get(peerId) === wiring) this.dropSession(peerId);
    };
    attemptState.published = wiring;
    this.sessions.set(peerId, wiring);
    return wiring;
  }

  /** @internal */
  async sendRequest(
    peer: BuyerPeerView,
    req: SerializedHttpRequest,
    callbacks?: { onChunk?: (data: Uint8Array, done: boolean) => void },
  ): Promise<SerializedHttpResponse> {
    const session = await this.requireSession(peer.peerId, peerCapabilitiesOf(peer));
    await this.negotiator.recoverPendingReserveBeforeRequest(peer, session.conn);
    const streamCallbacks = callbacks?.onChunk
      ? {
          onResponseChunk: (chunk: { data: Uint8Array; done: boolean }) =>
            callbacks.onChunk!(chunk.data, chunk.done),
        }
      : undefined;
    return this.handler.sendRequest(peer, req, streamCallbacks);
  }

  disconnect(sellerPeerId: string): void {
    const peerId = toPeerId(sellerPeerId.toLowerCase());
    this.cancelPendingSession(peerId, new Error(`Session disconnected for peer ${peerId}`));
    const session = this.sessions.get(peerId);
    session?.conn.close();
    this.dropSession(peerId);
  }

  closeAll(): void {
    for (const peerId of [...this.sessionPromises.keys()]) {
      this.cancelPendingSession(peerId, new Error(`Session disconnected for peer ${peerId}`));
    }
    for (const [peerId, session] of [...this.sessions]) {
      session.conn.close();
      this.dropSession(peerId);
    }
  }

  listActiveChannels(): StoredChannel[] {
    return this.store.getActiveChannelsByBuyer(CHANNEL_ROLE.BUYER, this.identity.wallet.address);
  }

  /** @internal */
  getActiveChannelForPeer(sellerPeerId: string): StoredChannel | null {
    return this.store.getActiveChannelByPeerAndBuyer(
      toPeerId(sellerPeerId.toLowerCase()),
      CHANNEL_ROLE.BUYER,
      this.identity.wallet.address,
    );
  }

  /** Start the contract grace period using the buyer's configured operator signer. */
  async requestOnChainClose(channelId: string, operatorSigner: AbstractSigner): Promise<string> {
    this.assertOwnedActiveChannel(channelId);
    if (!this.channelsClient) throw new Error('channels client unavailable');
    return this.channelsClient.requestClose(operatorSigner, channelId);
  }

  /** Release the remaining reserve after the contract grace period has elapsed. */
  async withdrawTimedOutChannel(channelId: string, operatorSigner: AbstractSigner): Promise<string> {
    this.assertOwnedActiveChannel(channelId);
    if (!this.channelsClient) throw new Error('channels client unavailable');
    const txHash = await this.channelsClient.withdraw(operatorSigner, channelId);
    this.store.updateChannelStatus(channelId, CHANNEL_STATUS.TIMEOUT);
    await this.store.flush?.();
    return txHash;
  }

  /** Close all transports, flush storage, and release this buyer for another tab. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const peerId of [...this.sessionPromises.keys()]) {
      this.cancelPendingSession(peerId, new Error('AntseedWebClient is closed'));
    }
    await this.negotiator.drainPendingNeedAuth();
    this.closeAll();
    this.negotiator.cleanup();
    try {
      await this.store.flush?.();
      await this.store.close?.();
    } finally {
      await this.tabLock?.release();
    }
  }

  private cancelPendingSession(peerId: PeerId, error: Error): void {
    const pending = this.sessionPromises.get(peerId);
    if (!pending) return;
    this.sessionPromises.delete(peerId);
    pending.state.cancelReason = 'disconnected';
    pending.controller.abort(error);
  }

  /** @internal */
  async requestChannelClose(
    peer: BuyerPeerView,
    options?: { includeAuth?: boolean; timeoutMs?: number },
  ): Promise<CloseChannelResultPayload> {
    const session = await this.requireSession(peer.peerId, peerCapabilitiesOf(peer));
    const result = await this.negotiator.requestChannelClose(peer.peerId, session.conn, options);
    await this.store.flush?.();
    return result;
  }

  private dropSession(peerId: PeerId): void {
    const session = this.sessions.get(peerId);
    session?.verificationMux.close();
    this.negotiator.onPeerDisconnect(peerId);
    this.sessions.delete(peerId);
  }

  private failSession(peerId: PeerId, cause: unknown, wiring: SessionWiring): void {
    if (this.sessions.get(peerId) !== wiring) return;
    const error = cause instanceof Error ? cause : new Error(String(cause));
    try {
      this.options.onError?.(error, { sellerPeerId: peerId });
    } catch {
      // Error observers are diagnostic only and must not create a second
      // unhandled rejection while the failed session is being torn down.
    } finally {
      if (this.sessions.get(peerId) === wiring) {
        this.disconnect(peerId);
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('AntseedWebClient is closed');
  }

  private assertOwnedActiveChannel(channelId: string): StoredChannel {
    this.assertOpen();
    const channel = this.store.getChannel(channelId);
    if (
      !channel
      || channel.status !== CHANNEL_STATUS.ACTIVE
      || channel.role !== CHANNEL_ROLE.BUYER
      || channel.buyerEvmAddr.toLowerCase() !== this.identity.wallet.address.toLowerCase()
    ) {
      throw new Error('active channel is not owned by this buyer');
    }
    return channel;
  }
}

export function sellerSummaryFromMetadata(metadata: PeerMetadata): SellerSummary {
  const providers = metadata.providers.map((provider) => provider.provider);
  const firstProvider = metadata.providers[0];
  const {
    providerPricing,
    providerServiceCategories,
    providerServiceApiProtocols,
    providerServiceUnitBillingModels,
    providerServiceCapabilities,
    providerServiceHealth,
    providerServicePerformance,
  } = mergeProviderAnnouncements(metadata.providers);

  return {
    peerId: toPeerId(metadata.peerId.toLowerCase()),
    ...(metadata.displayName ? { displayName: metadata.displayName } : {}),
    ...(metadata.publicAddress ? { publicAddress: metadata.publicAddress } : {}),
    ...(metadata.sellerContract ? { sellerContract: metadata.sellerContract } : {}),
    metadata,
    providers,
    ...(metadata.capabilities?.length ? { capabilities: [...metadata.capabilities] } : {}),
    ...(Object.keys(providerPricing).length ? { providerPricing } : {}),
    ...(Object.keys(providerServiceCategories).length ? { providerServiceCategories } : {}),
    ...(Object.keys(providerServiceApiProtocols).length ? { providerServiceApiProtocols } : {}),
    ...(Object.keys(providerServiceUnitBillingModels).length
      ? { providerServiceUnitBillingModels }
      : {}),
    ...(Object.keys(providerServiceCapabilities).length ? { providerServiceCapabilities } : {}),
    ...(Object.keys(providerServiceHealth).length ? { providerServiceHealth } : {}),
    ...(Object.keys(providerServicePerformance).length ? { providerServicePerformance } : {}),
    defaultInputUsdPerMillion: firstProvider?.defaultPricing.inputUsdPerMillion,
    defaultOutputUsdPerMillion: firstProvider?.defaultPricing.outputUsdPerMillion,
    defaultCachedInputUsdPerMillion: firstProvider?.defaultPricing.cachedInputUsdPerMillion,
  };
}

export class SellerSession {
  constructor(
    private readonly client: AntseedWebClient,
    readonly peer: BuyerPeerView,
  ) {}

  /**
   * Send one request through the shared buyer stack: 402 negotiation,
   * NeedAuth signing, retries, and streaming all behave exactly like the
   * node buyer proxy.
   */
  async request(input: RequestInput, callbacks: StreamCallbacks = {}): Promise<SerializedHttpResponse> {
    const req: SerializedHttpRequest = {
      requestId: crypto.randomUUID(),
      method: input.method ?? 'POST',
      path: input.path,
      headers: {
        ...(input.provider ? { 'x-antseed-provider': input.provider } : {}),
        ...input.headers,
      },
      body: typeof input.body === 'string' ? new TextEncoder().encode(input.body) : input.body ?? new Uint8Array(0),
    };
    return this.client.sendRequest(this.peer, req, callbacks);
  }

  close(): void {
    this.client.disconnect(this.peer.peerId);
  }

  /** Ask the seller to settle and release this payment channel. */
  closeChannel(options?: {
    includeAuth?: boolean;
    timeoutMs?: number;
  }): Promise<CloseChannelResultPayload> {
    return this.client.requestChannelClose(this.peer, options);
  }

  /** Start the on-chain timeout path when cooperative close is unavailable. */
  requestOnChainClose(operatorSigner: AbstractSigner): Promise<string> {
    return this.client.requestOnChainClose(this.requireActiveChannel().sessionId, operatorSigner);
  }

  /** Withdraw after the on-chain close grace period. */
  withdrawTimedOutChannel(operatorSigner: AbstractSigner): Promise<string> {
    return this.client.withdrawTimedOutChannel(this.requireActiveChannel().sessionId, operatorSigner);
  }

  private requireActiveChannel(): StoredChannel {
    const channel = this.client.getActiveChannelForPeer(this.peer.peerId);
    if (!channel) throw new Error(`No active payment channel with seller ${this.peer.peerId.slice(0, 12)}...`);
    return channel;
  }
}

function resolveWallet(options: ClientOptions): BuyerSigner {
  const wallet = options.wallet
    ?? (options.privateKey ? signerFromPrivateKey(options.privateKey) : null);
  if (!wallet) throw new Error('provide privateKey or wallet');
  return wallet;
}
