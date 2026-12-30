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
  requestSentPricing,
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
  routableProviders,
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
import { createSdpReplayGuard, signerFromPrivateKey } from './identity.js';
import { abortSignalError } from './signaling.js';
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
const DEFAULT_MAX_SELLER_SNAPSHOT_AGE_MS = 15 * 60_000;
/** Timeout for the optional /sellers read inside connect(peerId). */
const SELLER_LIST_READ_TIMEOUT_MS = 5_000;

function peerCapabilitiesOf(peer: Pick<BuyerPeerView, 'capabilities' | 'metadata'>): string[] | undefined {
  return mergeSellerCapabilities(peer.capabilities, peer.metadata?.capabilities);
}

interface SessionWiring {
  conn: SellerConnection;
  proxyMux: ProxyMux;
  verificationMux: VerificationMux;
}

interface PendingSession {
  promise: Promise<SessionWiring>;
  controller: AbortController;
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
  /** What the relay's list last said of each seller: connect() by ID prices requests by it. */
  private readonly listedSellers = new Map<PeerId, { summary: SellerSummary; updatedAt: number }>();
  private listRead: { promise: Promise<void>; controller: AbortController } | null = null;
  private listReadSeq = 0;
  private listAppliedSeq = 0;
  private readonly unpricedSellersWarned = new Set<PeerId>();
  private readonly sdpReplayGuard = createSdpReplayGuard();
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
    return this.fetchSellers();
  }

  private async fetchSellers(signal?: AbortSignal): Promise<SellerSummary[]> {
    const readSeq = ++this.listReadSeq;
    const url = `${this.options.relayUrl.replace(/\/$/, '')}/sellers`;
    const res = signal ? await fetch(url, { signal }) : await fetch(url);
    if (!res.ok) throw new Error(`relay /sellers failed: ${res.status}`);
    const body = (await res.json()) as {
      peers: PeerMetadata[];
      static: { peerId: string; host: string; port: number }[];
      updatedAt: string;
    };
    const now = Date.now();
    const maxAge = this.options.maxSellerSnapshotAgeMs ?? DEFAULT_MAX_SELLER_SNAPSHOT_AGE_MS;
    const snapshotUpdatedAt = Date.parse(body.updatedAt);
    let useDiscoveredPeers = body.peers.length > 0;
    if (useDiscoveredPeers) {
      if (!Number.isFinite(snapshotUpdatedAt) || now - snapshotUpdatedAt > maxAge) {
        if (body.static.length === 0) throw new Error('relay seller snapshot is stale');
        useDiscoveredPeers = false;
      }
    }
    const byId = new Map<PeerId, SellerSummary>();
    const discoveredPeerIds = new Set<PeerId>();
    for (const entry of body.static) {
      const peerId = toPeerId(entry.peerId.toLowerCase());
      byId.set(peerId, { peerId, providers: [], publicAddress: `${entry.host}:${entry.port}` });
    }
    if (useDiscoveredPeers) {
      for (const metadata of body.peers) {
        const peer = sellerSummaryFromMetadata(metadata);
        byId.set(peer.peerId, peer);
        discoveredPeerIds.add(peer.peerId);
      }
    }
    // Apply only if no newer list read already landed; replace the last list unless its discovered
    // sellers were dropped as stale (then keep previously cached priced entries intact).
    if (readSeq >= this.listAppliedSeq) {
      this.listAppliedSeq = readSeq;
      if (useDiscoveredPeers || body.peers.length === 0) {
        this.listedSellers.clear();
        for (const [peerId, summary] of byId) {
          const updatedAt = useDiscoveredPeers && discoveredPeerIds.has(peerId) ? snapshotUpdatedAt : now;
          this.listedSellers.set(peerId, { summary, updatedAt });
        }
      } else {
        for (const [peerId, summary] of byId) {
          if (!this.listedSellers.has(peerId)) {
            this.listedSellers.set(peerId, { summary, updatedAt: now });
          }
        }
      }
    }
    return [...byId.values()];
  }

  private cachedListedSeller(peerId: PeerId): SellerSummary | undefined {
    const cached = this.listedSellers.get(peerId);
    if (!cached) return undefined;
    const maxAge = this.options.maxSellerSnapshotAgeMs ?? DEFAULT_MAX_SELLER_SNAPSHOT_AGE_MS;
    if (Date.now() - cached.updatedAt > maxAge) {
      this.listedSellers.delete(peerId);
      return undefined;
    }
    return cached.summary;
  }

  /**
   * The relay's entry for a seller connected by ID: the one sellers() last returned (while fresh),
   * or one bounded read of the relay's list. Connects waiting at the same time share one read. A
   * list that cannot be read in time leaves the seller unknown.
   */
  private async listedSeller(peerId: PeerId): Promise<SellerSummary | undefined> {
    const cached = this.cachedListedSeller(peerId);
    if (cached) return cached;
    if (!this.listRead) {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const aborted = new Promise<void>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      const fetched = this.fetchSellers(controller.signal).then(() => undefined, () => undefined);
      const promise = Promise.race([fetched, aborted]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
        if (this.listRead?.controller === controller) this.listRead = null;
      });
      timer = setTimeout(() => controller.abort(), SELLER_LIST_READ_TIMEOUT_MS);
      timer.unref?.();
      this.listRead = { promise, controller };
    }
    await this.listRead.promise;
    return this.cachedListedSeller(peerId);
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
    // A request is priced at the price the seller announced (its metadata from the relay, or the
    // caller's `peer` extras), never at one the seller names later. Read alongside the connection.
    const listed = typeof seller === 'string' && !hasAnnouncedPrice(peer) ? this.listedSeller(peerId) : undefined;
    const mergedCapabilities = mergeSellerCapabilities(
      peerCapabilitiesOf(sellerView),
      peerCapabilitiesOf(peer),
    );
    await this.requireSession(peerId, mergedCapabilities);
    // The listed entry prices and routes requests; the session's capabilities, its metadata's
    // included, stay those it was opened with.
    const { capabilities: _listedCapabilities, metadata: listedMetadata, ...listedView } = ((await listed) ?? {}) as Partial<SellerSummary>;
    this.assertOpen();
    const peerView: BuyerPeerView = {
      ...listedView,
      ...(listedMetadata ? { metadata: { ...listedMetadata, capabilities: [] } } : {}),
      ...sellerView,
      ...peer,
      peerId,
      ...(mergedCapabilities ? { capabilities: mergedCapabilities } : {}),
    };
    return new SellerSession(this, peerView);
  }

  private configuredSellerPeerId(): PeerId | null {
    return this.options.connection?.sellerPeerId !== undefined
      ? toPeerId(this.options.connection.sellerPeerId.toLowerCase())
      : null;
  }

  private assertAllowedSellerPeerId(peerId: PeerId): void {
    const pinned = this.configuredSellerPeerId();
    if (pinned !== null && pinned !== peerId) {
      throw new Error(`Configured sellerPeerId ${pinned} does not match requested peer ${peerId}`);
    }
  }

  private hasTrustedSignedSdpRequirement(peerId: PeerId): boolean {
    return this.signedSdpPeers.has(peerId) || requiresSignedSdp(this.options.connection);
  }

  private assertSessionMeetsPolicy(peerId: PeerId, wiring: SessionWiring, needSignedSdp: boolean): SessionWiring {
    if (needSignedSdp && !wiring.conn.authenticatedSdp) {
      throw new Error(`refusing unsigned SDP session for ${peerId}: signed SDP is required`);
    }
    return wiring;
  }

  /** @internal */
  async requireSession(peerId: PeerId, sellerCapabilities?: string[]): Promise<SessionWiring> {
    this.assertOpen();
    const requestedPeerId = toPeerId(peerId.toLowerCase());
    this.assertAllowedSellerPeerId(requestedPeerId);
    // The trusted requirement covers configured capabilities and verified pins.
    const trustedStrict = this.hasTrustedSignedSdpRequirement(requestedPeerId);
    const needSignedSdp = trustedStrict || requiresSignedSdp(undefined, sellerCapabilities);

    // An open or pending session is never interrupted for a discovery hint. A caller whose policy
    // requires signed SDP gets an error from an unsigned one instead of a silent downgrade.
    // A trusted requirement (configuration or a verified pin) does replace an unsigned session.
    const existing = this.sessions.get(requestedPeerId);
    if (existing) {
      if (existing.conn.isOpen && (!trustedStrict || existing.conn.authenticatedSdp)) {
        return this.assertSessionMeetsPolicy(requestedPeerId, existing, needSignedSdp);
      }
      existing.conn.close();
      this.dropSession(requestedPeerId);
    }

    const pending = this.sessionPromises.get(requestedPeerId);
    if (pending) {
      return this.assertSessionMeetsPolicy(requestedPeerId, await pending.promise, needSignedSdp);
    }

    const peerCapabilities = this.signedSdpPeers.has(requestedPeerId)
      ? mergeSellerCapabilities(sellerCapabilities, [CONNECTION_CAPABILITY_SIGNED_SDP_V1])
      : sellerCapabilities;
    const effectiveCapabilities = mergeSellerCapabilities(
      this.options.connection?.sellerCapabilities,
      peerCapabilities,
    );
    const controller = new AbortController();
    const opening = this.openSession(requestedPeerId, effectiveCapabilities, needSignedSdp, controller);
    const pendingEntry: PendingSession = { promise: opening, controller };
    this.sessionPromises.set(requestedPeerId, pendingEntry);
    try {
      return await opening;
    } finally {
      if (this.sessionPromises.get(requestedPeerId)?.controller === controller) {
        this.sessionPromises.delete(requestedPeerId);
      }
    }
  }

  private async openSession(
    peerId: PeerId,
    sellerCapabilities: string[] | undefined,
    enforcedSignedSdp: boolean,
    controller: AbortController,
  ): Promise<SessionWiring> {
    const configuredSignal = this.options.connection?.signal;
    const forwardAbort = (): void => {
      controller.abort(configuredSignal?.reason);
    };
    const bridgeUrl = `${this.options.relayUrl.replace(/\/$/, '').replace(/^http/, 'ws')}/bridge/${peerId}`;
    let conn: SellerConnection;
    try {
      if (configuredSignal) {
        if (configuredSignal.aborted) {
          controller.abort(configuredSignal.reason);
        } else {
          configuredSignal.addEventListener('abort', forwardAbort, { once: true });
        }
      }
      conn = await SellerConnection.connect(bridgeUrl, this.identity.wallet, this.env, {
        ...this.options.connection,
        ...(this.options.connection?.sellerPeerId === undefined ? { sellerPeerId: peerId } : {}),
        replayGuard: this.options.connection?.replayGuard ?? this.sdpReplayGuard,
        signal: controller.signal,
        ...(sellerCapabilities ? { sellerCapabilities } : {}),
      });
    } finally {
      configuredSignal?.removeEventListener('abort', forwardAbort);
    }
    if (this.closed) {
      conn.close();
      throw new Error('AntseedWebClient is closed');
    }
    if (controller.signal.aborted || this.sessionPromises.get(peerId)?.controller !== controller) {
      conn.close();
      throw abortSignalError(controller.signal);
    }
    if (!conn.isOpen) {
      conn.close();
      throw new Error(`Connection closed before session activation for peer ${peerId}`);
    }
    try {
      this.assertAllowedSellerPeerId(peerId);
    } catch (error) {
      conn.close();
      throw error;
    }
    if ((enforcedSignedSdp || this.hasTrustedSignedSdpRequirement(peerId)) && !conn.authenticatedSdp) {
      conn.close();
      throw new Error(`Seller ${peerId} requires signed SDP`);
    }
    // Pin signed-SDP enforcement for this seller only after cryptographic answer verification.
    if (conn.authenticatedSdp) {
      this.signedSdpPeers.add(peerId);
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
    if (!this.unpricedSellersWarned.has(peer.peerId) && requestSentPricing(peer, req) === null) {
      this.unpricedSellersWarned.add(peer.peerId);
      console.warn(
        `[antseed] No price is known for seller ${peer.peerId}: per-request charges are refused and ` +
        'catch-ups are signed only within the overdraft window (maxPerRequestUsdc) of each channel, ' +
        'after which the channel is retired. Pass its pricing to connect() to pay it in full.',
      );
    }
    await this.negotiator.recoverPendingReserveBeforeRequest(peer, session.conn);
    const streamCallbacks = callbacks?.onChunk
      ? {
          // A stream can open with bytes of its own, which come before its chunks and only here.
          onResponseStart: (start: SerializedHttpResponse, { streaming }: { streaming: boolean }) => {
            if (streaming && start.body.length > 0) callbacks.onChunk!(start.body, false);
          },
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
    const { peerId } = this.assertOwnedActiveChannel(channelId);
    if (!this.channelsClient) throw new Error('channels client unavailable');
    const txHash = await this.channelsClient.withdraw(operatorSigner, channelId);
    // Checked after the wait: another channel may have replaced this one meanwhile, and the
    // payment state kept per seller, such as a pending reserve, belongs to the live one.
    const { bpm } = this.negotiator;
    if (bpm.getActiveSession(peerId)?.sessionId === channelId) {
      bpm.retireSession(peerId, CHANNEL_STATUS.TIMEOUT);
    } else {
      this.store.updateChannelStatus(channelId, CHANNEL_STATUS.TIMEOUT);
    }
    await this.store.flush?.();
    return txHash;
  }

  /** Close all transports, flush storage, and release this buyer for another tab. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.listRead?.controller.abort();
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

/** The view names a token price for the seller: a provider's or the peer's default. */
function hasAnnouncedPrice(view: Partial<BuyerPeerView>): boolean {
  return Object.keys(view.providerPricing ?? {}).length > 0
    || view.defaultInputUsdPerMillion != null
    || view.defaultOutputUsdPerMillion != null;
}

export function sellerSummaryFromMetadata(metadata: PeerMetadata): SellerSummary {
  // The signed document stays as it is; only names a buyer can match are routed to.
  const announcements = routableProviders(metadata.providers);
  const providers = announcements.map((provider) => provider.provider);
  const firstProvider = announcements[0];
  const {
    providerPricing,
    providerServiceCategories,
    providerServiceApiProtocols,
    providerServiceUnitBillingModels,
    providerServiceCapabilities,
    providerServiceHealth,
    providerServicePerformance,
  } = mergeProviderAnnouncements(announcements);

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
