import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import {
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  CONNECTION_CAPABILITY_SIGNED_SDP_V1,
  MessageType,
  announcedPrice,
  appendMetadataSignature,
  buildConnectionAuthPayload,
  bytesToHex,
  computeOneOffChannelPlan,
  encodeFrame,
  signData,
  toPeerId,
  verifyAndDecodeMetadata,
  verifyUtf8,
  type PeerMetadata,
} from '@antseed/protocol';
import { estimateUnitRequestCost } from '@antseed/buyer-core';
import { DHTNode, PeerAnnouncer, encodeMetadataForSigning } from '@antseed/node/discovery';
import { identityFromPrivateKeyHex } from '@antseed/node/p2p';
import { SellerRequestHandler } from '../../node/src/seller-request-handler.js';
import {
  buildSdpAuthEnvelope as nodeBuildSdpAuthEnvelope,
  verifyConnectionAuthEnvelope as nodeVerifyConnectionAuthEnvelope,
  verifySdpAuthEnvelope as nodeVerifySdpAuthEnvelope,
} from '../../node/src/p2p/connection-auth.js';
import { AntseedWebClient } from './client.js';
import { SellerConnection } from './connection.js';
import { SdpNonceReplayGuard, verifySdpAuthEnvelope } from './identity.js';
import type { WebSocketLike } from './signaling.js';

afterEach(() => vi.restoreAllMocks());

const SELLER_WALLET = new Wallet('0x' + '11'.repeat(32));
const BUYER_WALLET = new Wallet('0x' + '22'.repeat(32));
const MITM_WALLET = new Wallet('0x' + '33'.repeat(32));
const SELLER_PEER_ID = toPeerId(SELLER_WALLET.address.slice(2).toLowerCase());
const BUYER_PEER_ID = toPeerId(BUYER_WALLET.address.slice(2).toLowerCase());
const MITM_PEER_ID = toPeerId(MITM_WALLET.address.slice(2).toLowerCase());

const OFFER_SDP = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 11:22:33:44:55:66\r\n';
const PRANSWER_SDP = 'v=0\r\no=- 2 0 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 77:88:99:AA:BB:CC\r\n';
const ANSWER_SDP = 'v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:BB:CC:DD:EE:FF\r\n';
const MITM_ANSWER_SDP = 'v=0\r\no=- 3 1 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 EE:EE:EE:EE:EE:EE\r\n';

interface RelayResponder {
  send: (msg: Record<string, unknown>) => void;
  sendBatch: (messages: Record<string, unknown>[]) => void;
  close: (code?: number, reason?: string) => void;
}

interface HarnessOptions {
  channelOpen?: 'microtask' | 'sync';
  /** When true, only `type === 'answer'` opens the fake DataChannel (`pranswer` stays connecting). */
  openOnlyOnFinalAnswer?: boolean;
  onHello?: (hello: Record<string, unknown>, relay: RelayResponder) => void;
  afterChannelOpen?: (relay: RelayResponder) => void;
}

interface FakeHarness {
  sentMessages: Record<string, unknown>[];
  appliedRemoteDescriptions: RTCSessionDescriptionInit[];
  connectionCount: () => number;
  env: {
    RTCPeerConnection: typeof RTCPeerConnection;
    WebSocket: new (url: string) => WebSocketLike;
  };
}

function createSignalingHarness(
  onOffer: (
    offer: Record<string, unknown>,
    sendFromRelay: (msg: Record<string, unknown>) => void,
    relay: RelayResponder,
  ) => void,
  options: HarnessOptions = {},
): FakeHarness {
  const sentMessages: Record<string, unknown>[] = [];
  const appliedRemoteDescriptions: RTCSessionDescriptionInit[] = [];
  let wsCount = 0;
  let lastRelay: RelayResponder | null = null;

  class FakeWebSocket implements WebSocketLike {
    binaryType = 'arraybuffer';
    readyState = 0;
    private listeners = new Map<string, ((event: any) => void)[]>();
    private readonly relay: RelayResponder;

    constructor(_url: string) {
      wsCount++;
      this.relay = {
        send: (msg) => {
          if (this.readyState !== 1) return;
          this.emit('message', { data: JSON.stringify(msg) + '\n' });
        },
        sendBatch: (messages) => {
          if (this.readyState !== 1) return;
          this.emit('message', { data: messages.map((m) => JSON.stringify(m)).join('\n') + '\n' });
        },
        close: (code = 1000, reason = '') => this.close(code, reason),
      };
      lastRelay = this.relay;
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.emit('open', {});
      });
    }

    addEventListener(type: string, listener: (event: any) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }

    send(data: string): void {
      for (const line of data.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        sentMessages.push(parsed);
        if (parsed.type === 'hello' && options.onHello) {
          queueMicrotask(() => options.onHello?.(parsed, this.relay));
        } else if (parsed.type === 'sdp') {
          queueMicrotask(() => onOffer(parsed, this.relay.send, this.relay));
        }
      }
    }

    close(code = 1000, reason = ''): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close', { code, reason });
    }

    private emit(type: string, event: unknown): void {
      for (const listener of this.listeners.get(type) ?? []) {
        listener(event);
      }
    }
  }

  class FakeRTCPeerConnection {
    connectionState: RTCPeerConnectionState = 'new';
    onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    private readonly relayForPc: RelayResponder | null = lastRelay;
    private channel: {
      readyState: RTCDataChannelState;
      binaryType: string;
      onopen: (() => void) | null;
      onerror: ((e: unknown) => void) | null;
      onclose: ((e: unknown) => void) | null;
      onmessage: ((e: unknown) => void) | null;
      send: () => void;
      close: () => void;
    } | null = null;

    createDataChannel(): RTCDataChannel {
      const ch = {
        readyState: 'connecting' as RTCDataChannelState,
        binaryType: 'arraybuffer',
        onopen: null as (() => void) | null,
        onerror: null as ((e: unknown) => void) | null,
        onclose: null as ((e: unknown) => void) | null,
        onmessage: null as ((e: unknown) => void) | null,
        send: () => {},
        close: () => { ch.readyState = 'closed'; },
      };
      this.channel = ch;
      return ch as unknown as RTCDataChannel;
    }

    async createOffer(): Promise<RTCSessionDescriptionInit> {
      return { type: 'offer', sdp: OFFER_SDP };
    }

    async setLocalDescription(_desc: RTCSessionDescriptionInit): Promise<void> {}

    async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
      appliedRemoteDescriptions.push(desc);
      if (options.openOnlyOnFinalAnswer && desc.type !== 'answer') return;
      this.connectionState = 'connected';
      if (this.channel && this.channel.readyState === 'connecting') {
        this.channel.readyState = 'open';
        const openNow = () => {
          this.channel?.onopen?.();
          if (this.relayForPc) options.afterChannelOpen?.(this.relayForPc);
        };
        if (options.channelOpen === 'sync') {
          openNow();
        } else {
          queueMicrotask(openNow);
        }
      }
    }

    async addIceCandidate(_candidate: RTCIceCandidateInit): Promise<void> {}

    close(): void {
      this.connectionState = 'closed';
      this.channel?.close();
    }
  }

  return {
    sentMessages,
    appliedRemoteDescriptions,
    connectionCount: () => wsCount,
    env: {
      RTCPeerConnection: FakeRTCPeerConnection as unknown as typeof RTCPeerConnection,
      WebSocket: FakeWebSocket,
    },
  };
}

function makeSignedMetadata(
  wallet: Wallet,
  overrides: Partial<PeerMetadata> = {},
  serviceOrder?: 'legacy-locale' | 'code-unit',
): PeerMetadata {
  const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
  const base: PeerMetadata = {
    peerId,
    version: 12,
    region: 'us-east-1',
    timestamp: Date.now(),
    capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    providers: [{
      provider: 'openai',
      services: ['test-1.1-alpha', 'test-1-beta'],
      defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      servicePricing: {
        'test-1.1-alpha': { inputUsdPerMillion: 1.5, outputUsdPerMillion: 3 },
        'test-1-beta': { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
      },
      maxConcurrency: 4,
      currentLoad: 0,
    }],
    signature: '',
    ...overrides,
  };
  const body = encodeMetadataForSigning(base, serviceOrder ? { serviceOrder } : undefined);
  return { ...base, signature: bytesToHex(signData(wallet, body)) };
}

function verifyLegacyV1Hello(hello: Record<string, unknown>): boolean {
  const auth = hello.auth as { peerId?: string; ts?: number; nonce?: string; sig?: string; v?: unknown } | undefined;
  if (!auth || auth.v !== undefined) return false;
  if (typeof auth.peerId !== 'string' || typeof auth.ts !== 'number' || typeof auth.nonce !== 'string' || typeof auth.sig !== 'string') {
    return false;
  }
  const payload = buildConnectionAuthPayload('hello', auth.peerId, auth.ts, auth.nonce);
  return verifyUtf8(auth.peerId, payload, auth.sig);
}

describe('web-sdk transport security', () => {
  it('sends v2 capability-bound hello and signed SDP offer verified by @antseed/node when signed SDP is required', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000 },
      env: harness.env,
    });

    const session = await client.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    session.close();
    await client.close();

    const hello = harness.sentMessages.find((m) => m.type === 'hello') as {
      type: 'hello';
      auth: { peerId: string; ts: number; nonce: string; sig: string; v?: 2 };
      capabilities?: string[];
    };
    expect(hello).toBeDefined();
    expect(hello.capabilities).toContain(CONNECTION_CAPABILITY_SIGNED_SDP_V1);
    expect(hello.auth.v).toBe(2);
    expect(nodeVerifyConnectionAuthEnvelope({
      type: 'hello',
      auth: hello.auth,
      wireCapabilities: hello.capabilities,
    })).toMatchObject({ ok: true, peerId: BUYER_PEER_ID });
    expect(nodeVerifyConnectionAuthEnvelope({
      type: 'hello',
      auth: hello.auth,
      wireCapabilities: [],
    }).ok).toBe(false);

    const offer = harness.sentMessages.find((m) => m.type === 'sdp') as {
      type: 'sdp';
      sdp: string;
      descriptionType: string;
      auth?: { peerId: string; ts: number; nonce: string; sig: string };
    };
    expect(offer).toBeDefined();
    expect(offer.auth).toBeDefined();
    expect(nodeVerifySdpAuthEnvelope({
      auth: offer.auth,
      expectedPeerId: BUYER_PEER_ID,
      descriptionType: offer.descriptionType,
      sdp: offer.sdp,
    })).toMatchObject({ ok: true, peerId: BUYER_PEER_ID });
  });

  it('preserves v1-only seller rollout interop by default while enforcing signed SDP when advertised or configured', async () => {
    const createV1OnlyHarness = () => {
      let helloAccepted = false;
      return createSignalingHarness(
        (_offer, sendFromRelay) => {
          if (!helloAccepted) return;
          sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
        },
        {
          onHello: (hello, relay) => {
            if (!verifyLegacyV1Hello(hello)) {
              relay.close(1000, 'v1-only seller rejected v2 hello');
              return;
            }
            helloAccepted = true;
          },
        },
      );
    };

    // Unchanged caller connecting by bare peerId (no signed-sdp advertised) keeps working against v1-only sellers.
    const rolloutHarness = createV1OnlyHarness();
    const rolloutClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000 },
      env: rolloutHarness.env,
    });
    const session = await rolloutClient.connect(SELLER_PEER_ID);
    expect(rolloutHarness.connectionCount()).toBe(1);
    const legacyHello = rolloutHarness.sentMessages.find((m) => m.type === 'hello') as { auth: { v?: number } };
    expect(legacyHello.auth.v).toBeUndefined();
    session.close();
    await rolloutClient.close();

    // Explicit requireSignedSdp: true sends v2 hello, fails against a v1-only seller, and NEVER falls back.
    const strictHarness = createV1OnlyHarness();
    const strictClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: true },
      env: strictHarness.env,
    });
    await expect(strictClient.connect(SELLER_PEER_ID)).rejects.toThrow(/v1-only seller rejected v2 hello/);
    expect(strictHarness.connectionCount()).toBe(1);
    await strictClient.close();

    // Verified signed-sdp capability automatically enforces v2 + signed SDP and forbids legacy downgrade.
    const capHarness = createV1OnlyHarness();
    const capClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: capHarness.env,
    });
    await expect(
      capClient.connect({
        peerId: SELLER_PEER_ID,
        providers: [],
        capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
      }),
    ).rejects.toThrow(/v1-only seller rejected v2 hello/);
    expect(capHarness.connectionCount()).toBe(1);
    await capClient.close();
  });

  it('preserves three-argument SellerConnection.connect for relative bridge URLs and custom bridge paths', async () => {
    const signedHarness = createSignalingHarness((_offer, sendFromRelay) => {
      const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
    });

    // Relative same-origin /bridge/<peerId> URL resolves against page origin and authenticates seller SDP.
    const originalLocation = globalThis.location;
    Object.defineProperty(globalThis, 'location', {
      value: { href: 'https://app.example/chat' },
      configurable: true,
    });
    try {
      const relConn = await SellerConnection.connect(
        `/bridge/${SELLER_PEER_ID}`,
        BUYER_WALLET,
        signedHarness.env,
      );
      expect(relConn.isOpen).toBe(true);
      expect(relConn.authenticatedSdp).toBe(true);
      relConn.close();

      // Wrong-signer answer on relative /bridge/<peerId> is still rejected.
      const mitmHarness = createSignalingHarness((_offer, sendFromRelay) => {
        const auth = nodeBuildSdpAuthEnvelope(MITM_PEER_ID, MITM_WALLET, 'answer', MITM_ANSWER_SDP);
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP, auth });
      });
      await expect(
        SellerConnection.connect(`/bridge/${SELLER_PEER_ID}`, BUYER_WALLET, mitmHarness.env),
      ).rejects.toThrow(/SDP signature.*rejected/i);
    } finally {
      Object.defineProperty(globalThis, 'location', {
        value: originalLocation,
        configurable: true,
      });
    }

    // Three-argument call with a custom bridge path keeps working against legacy and modern sellers.
    const unsignedHarness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
    });
    const customLegacy = await SellerConnection.connect(
      'ws://relay.invalid/custom-signaling',
      BUYER_WALLET,
      unsignedHarness.env,
    );
    expect(customLegacy.isOpen).toBe(true);
    expect(customLegacy.authenticatedSdp).toBe(false);
    customLegacy.close();

    const customSigned = await SellerConnection.connect(
      'ws://relay.invalid/custom-signaling',
      BUYER_WALLET,
      signedHarness.env,
    );
    expect(customSigned.isOpen).toBe(true);
    expect(customSigned.authenticatedSdp).toBe(false);
    customSigned.close();

    // Rejects when explicit sellerPeerId and bridge URL peerId disagree.
    await expect(
      SellerConnection.connect(
        `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
        BUYER_WALLET,
        signedHarness.env,
        { sellerPeerId: MITM_PEER_ID },
      ),
    ).rejects.toThrow(/does not match bridge URL/i);

    // Fails closed when signed SDP is required without an explicit or bridge-URL peerId.
    await expect(
      SellerConnection.connect(
        'ws://relay.invalid/custom-signaling',
        BUYER_WALLET,
        signedHarness.env,
        { requireSignedSdp: true },
      ),
    ).rejects.toThrow(/sellerPeerId is required/i);
  });

  it.each([
    {
      name: 'an unsigned SDP answer when signed SDP is required',
      makeAnswer: () => ({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP }),
      expectedError: /unsigned SDP/i,
    },
    {
      name: 'an SDP answer signed by a MITM peer instead of the target seller',
      makeAnswer: () => ({
        type: 'sdp',
        descriptionType: 'answer',
        sdp: MITM_ANSWER_SDP,
        auth: nodeBuildSdpAuthEnvelope(MITM_PEER_ID, MITM_WALLET, 'answer', MITM_ANSWER_SDP),
      }),
      expectedError: /SDP signature.*rejected/i,
    },
    {
      name: 'a seller-signed SDP answer whose fingerprint was tampered with by the relay',
      makeAnswer: () => ({
        type: 'sdp',
        descriptionType: 'answer',
        sdp: MITM_ANSWER_SDP,
        auth: nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP),
      }),
      expectedError: /SDP signature.*rejected/i,
    },
    {
      name: 'a seller SDP answer with a timestamp outside the 30s skew window',
      makeAnswer: () => ({
        type: 'sdp',
        descriptionType: 'answer',
        sdp: ANSWER_SDP,
        auth: nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP, Date.now() - 60_000),
      }),
      expectedError: /skew/i,
    },
  ])('rejects $name', async ({ makeAnswer, expectedError }) => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay(makeAnswer());
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: true },
      env: harness.env,
    });

    await expect(client.connect(SELLER_PEER_ID)).rejects.toThrow(expectedError);
    expect(harness.appliedRemoteDescriptions).toHaveLength(0);
    await client.close();
  });

  it('rejects a replayed seller SDP answer across reconnects on the same client', async () => {
    const fixedAuth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth: fixedAuth });
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: true },
      env: harness.env,
    });

    const first = await client.connect(SELLER_PEER_ID);
    first.close();
    await expect(client.connect(SELLER_PEER_ID)).rejects.toThrow(/replayed/i);
    expect(harness.appliedRemoteDescriptions).toHaveLength(1);
    await client.close();
  });

  it('clears authenticatedSdp when an unsigned final answer replaces a signed provisional pranswer', async () => {
    const harness = createSignalingHarness(
      (_offer, _send, relay) => {
        const pranswerAuth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'pranswer', PRANSWER_SDP);
        relay.sendBatch([
          { type: 'sdp', descriptionType: 'pranswer', sdp: PRANSWER_SDP, auth: pranswerAuth },
          { type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP },
        ]);
      },
      { openOnlyOnFinalAnswer: true },
    );

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness.env,
    });

    await client.connect(SELLER_PEER_ID);
    const legacyWiring = await client.requireSession(SELLER_PEER_ID);
    expect(legacyWiring.conn.authenticatedSdp).toBe(false);
    expect(harness.connectionCount()).toBe(1);

    // Verified signed-sdp discovery must NOT reuse the connection whose active final answer was unsigned.
    await expect(
      client.connect({
        peerId: SELLER_PEER_ID,
        providers: [],
        capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
      }),
    ).rejects.toThrow(/unsigned SDP/i);
    expect(harness.connectionCount()).toBe(2);
    await client.close();
  });

  it('waits for the final SDP answer before resolving when the DataChannel opens on pranswer', async () => {
    // 1. Strict mode: DataChannel opens on signed pranswer, but connect() stays pending until the final signed answer arrives.
    let strictRelay: RelayResponder | null = null;
    const strictHarness = createSignalingHarness((_offer, _send, relay) => {
      strictRelay = relay;
      const pranswerAuth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'pranswer', PRANSWER_SDP);
      relay.send({ type: 'sdp', descriptionType: 'pranswer', sdp: PRANSWER_SDP, auth: pranswerAuth });
    });

    let strictSettled = false;
    const strictConnPromise = SellerConnection.connect(
      `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
      BUYER_WALLET,
      strictHarness.env,
      { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 2_000 },
    ).then((conn) => {
      strictSettled = true;
      return conn;
    });

    await waitForCondition(() => strictHarness.appliedRemoteDescriptions.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(strictSettled).toBe(false);

    const finalAuth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
    strictRelay!.send({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth: finalAuth });
    const strictConn = await strictConnPromise;
    expect(strictConn.isOpen).toBe(true);
    expect(strictConn.authenticatedSdp).toBe(true);
    expect(strictHarness.appliedRemoteDescriptions.map((d) => d.type)).toEqual(['pranswer', 'answer']);
    strictConn.close();

    // 2. Legacy mode: DataChannel opens on signed pranswer, followed later by an unsigned final answer -> authenticatedSdp is false.
    let legacyRelay: RelayResponder | null = null;
    const legacyHarness = createSignalingHarness((_offer, _send, relay) => {
      legacyRelay = relay;
      const pranswerAuth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'pranswer', PRANSWER_SDP);
      relay.send({ type: 'sdp', descriptionType: 'pranswer', sdp: PRANSWER_SDP, auth: pranswerAuth });
    });

    let legacySettled = false;
    const legacyConnPromise = SellerConnection.connect(
      `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
      BUYER_WALLET,
      legacyHarness.env,
      { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: false, connectTimeoutMs: 2_000 },
    ).then((conn) => {
      legacySettled = true;
      return conn;
    });

    await waitForCondition(() => legacyHarness.appliedRemoteDescriptions.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(legacySettled).toBe(false);

    legacyRelay!.send({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
    const legacyConn = await legacyConnPromise;
    expect(legacyConn.isOpen).toBe(true);
    expect(legacyConn.authenticatedSdp).toBe(false);
    expect(legacyHarness.appliedRemoteDescriptions.map((d) => d.type)).toEqual(['pranswer', 'answer']);
    legacyConn.close();

    // 3. Strict mode: DataChannel opens on signed pranswer, followed later by an unsigned final answer -> rejects!
    let rejectRelay: RelayResponder | null = null;
    const rejectHarness = createSignalingHarness((_offer, _send, relay) => {
      rejectRelay = relay;
      const pranswerAuth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'pranswer', PRANSWER_SDP);
      relay.send({ type: 'sdp', descriptionType: 'pranswer', sdp: PRANSWER_SDP, auth: pranswerAuth });
    });
    const rejectPromise = SellerConnection.connect(
      `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
      BUYER_WALLET,
      rejectHarness.env,
      { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 2_000 },
    );
    await waitForCondition(() => rejectHarness.appliedRemoteDescriptions.length === 1);
    rejectRelay!.send({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
    await expect(rejectPromise).rejects.toThrow(/unsigned SDP/i);
  });

  it('preserves configured signed-SDP capabilities when merging with a seller summary lacking signed-sdp', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP });
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: {
        connectTimeoutMs: 2_000,
        requireSignedSdp: false,
        sellerCapabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
      },
      env: harness.env,
    });

    // Summary lists another capability without signed-sdp; configured signed-sdp must stay enforced.
    await expect(
      client.connect({
        peerId: SELLER_PEER_ID,
        providers: [],
        capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
      }),
    ).rejects.toThrow(/unsigned SDP/i);
    await client.close();
  });

  it('does not reuse an open unsigned legacy session when verified metadata requires signed SDP', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness.env,
    });

    await client.connect(SELLER_PEER_ID);
    expect(harness.connectionCount()).toBe(1);

    await expect(
      client.connect({
        peerId: SELLER_PEER_ID,
        providers: [],
        capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
      }),
    ).rejects.toThrow(/unsigned SDP/i);
    expect(harness.connectionCount()).toBe(2);
    await client.close();
  });

  it('supersedes an in-flight legacy handshake and lets the superseded caller follow the replacement on seller close', async () => {
    const activeRelays: RelayResponder[] = [];
    const pendingOffers: Array<{ relay: RelayResponder }> = [];
    const harness = createSignalingHarness(
      (_offer, _send, relay) => {
        pendingOffers.push({ relay });
      },
      {
        onHello: (_hello, relay) => {
          // Model real Node ConnectionManager behavior: a second connection from the same
          // buyer immediately tears down the earlier pending signaling connection.
          for (const older of activeRelays.splice(0)) {
            older.close(1000, 'replaced by newer connection');
          }
          activeRelays.push(relay);
        },
      },
    );

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness.env,
    });

    const legacyPromise = client.connect(SELLER_PEER_ID);
    await waitForCondition(() => pendingOffers.length === 1);

    const strictPromise = client.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    await waitForCondition(() => pendingOffers.length === 2);

    const signedAuth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
    pendingOffers[1]!.relay.send({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth: signedAuth });

    const [legacySession, strictSession] = await Promise.all([legacyPromise, strictPromise]);
    expect(harness.connectionCount()).toBe(2);
    expect(strictSession.peer.peerId).toBe(SELLER_PEER_ID);
    expect(legacySession.peer.peerId).toBe(SELLER_PEER_ID);
    const liveWiring = await client.requireSession(SELLER_PEER_ID, [CONNECTION_CAPABILITY_SIGNED_SDP_V1]);
    expect(liveWiring.conn.authenticatedSdp).toBe(true);
    expect(harness.connectionCount()).toBe(2);
    await client.close();
  });

  it('cancels a slow legacy handshake before starting its signed replacement so a delayed legacy hello cannot displace it', async () => {
    const receivedHellos: Record<string, unknown>[] = [];
    const activeRelays: RelayResponder[] = [];
    const harness = createSignalingHarness(
      (_offer, sendFromRelay) => {
        const signedAuth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth: signedAuth });
      },
      {
        onHello: (hello, relay) => {
          receivedHellos.push(hello);
          // Model Node ConnectionManager: a later hello from the same buyer closes the existing session.
          for (const older of activeRelays.splice(0)) {
            older.close(1000, 'replaced by later hello');
          }
          activeRelays.push(relay);
        },
      },
    );

    // Delay ONLY the first (legacy v1) hello signature until after the signed replacement starts.
    let releaseLegacySign!: () => void;
    let legacySignStarted = false;
    const delayedWallet = new Proxy(BUYER_WALLET, {
      get(target, prop, receiver) {
        if (prop === 'signMessage') {
          return async (message: string | Uint8Array) => {
            if (!legacySignStarted && typeof message === 'string' && message.startsWith('antseed-msg-v1:hello|')) {
              legacySignStarted = true;
              await new Promise<void>((resolve) => {
                releaseLegacySign = resolve;
              });
            }
            return target.signMessage(message);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: delayedWallet,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness.env,
    });

    const legacyPromise = client.connect(SELLER_PEER_ID);
    await waitForCondition(() => legacySignStarted);

    // Start the strict signed replacement while legacy hello signing is still suspended.
    const strictPromise = client.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });

    // Now unblock the delayed legacy hello signing — it must abort without sending its hello.
    releaseLegacySign();

    const [legacySession, strictSession] = await Promise.all([legacyPromise, strictPromise]);
    expect(strictSession.peer.peerId).toBe(SELLER_PEER_ID);
    expect(legacySession.peer.peerId).toBe(SELLER_PEER_ID);
    // Only the signed v2 hello ever reached the seller; the cancelled legacy hello was never sent.
    expect(receivedHellos).toHaveLength(1);
    expect((receivedHellos[0]!.auth as { v?: number }).v).toBe(2);
    const liveWiring = await client.requireSession(SELLER_PEER_ID, [CONNECTION_CAPABILITY_SIGNED_SDP_V1]);
    expect(liveWiring.conn.authenticatedSdp).toBe(true);
    expect(liveWiring.conn.isOpen).toBe(true);
    await client.close();
  });

  it('pins signed-SDP enforcement for the client lifetime after authenticating a direct-connect seller answer', async () => {
    let attempt = 0;
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      attempt += 1;
      if (attempt === 1) {
        const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
      } else {
        // Relay attempts downgrade to an unsigned answer on reconnect.
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP });
      }
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000 },
      env: harness.env,
    });

    // Direct connect by bare peerId (no metadata, no requireSignedSdp) authenticates the first answer.
    const first = await client.connect(SELLER_PEER_ID);
    const firstWiring = await client.requireSession(SELLER_PEER_ID);
    expect(firstWiring.conn.authenticatedSdp).toBe(true);
    first.close();

    // Reconnecting to the same peerId now enforces signed SDP and rejects the unsigned answer.
    await expect(client.connect(SELLER_PEER_ID)).rejects.toThrow(/unsigned SDP/i);
    const secondHello = harness.sentMessages.filter((m) => m.type === 'hello')[1] as { auth: { v?: number } };
    expect(secondHello.auth.v).toBe(2);
    await client.close();
  });

  it('aborts and never publishes an in-flight unsigned handshake when concurrent sellers() verifies signed-sdp', async () => {
    let pendingRelay: RelayResponder | null = null;
    const harness = createSignalingHarness((_offer, _send, relay) => {
      pendingRelay = relay;
    });

    const signedMeta = makeSignedMetadata(SELLER_WALLET, {
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      peers: [signedMeta],
      static: [],
      updatedAt: new Date().toISOString(),
    }), { status: 200 }));

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000 },
      env: harness.env,
    });

    // Start an unsigned legacy connect by bare peerId and pause before the answer arrives.
    const pendingConnect = client.connect(SELLER_PEER_ID);
    await waitForCondition(() => pendingRelay !== null);

    // Concurrent discovery verifies that this seller advertises signed-sdp (no second connect() call!).
    const discovered = await client.sellers();
    expect(discovered.map((s) => s.peerId)).toEqual([SELLER_PEER_ID]);

    // Even if the relay tries to send an unsigned answer, the pending unsigned connect must reject.
    pendingRelay!.send({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
    await expect(pendingConnect).rejects.toThrow(/requires signed SDP/i);

    // Also verify the publication recheck directly when SellerConnection.connect resolves unsigned
    // after policy upgraded mid-flight.
    const fakeUnsignedConn = {
      isOpen: true,
      authenticatedSdp: false,
      close: vi.fn(),
      onFrame: () => {},
      onClose: () => {},
    } as unknown as SellerConnection;
    const secondClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      env: harness.env,
    });
    let resolveUnsigned!: (conn: SellerConnection) => void;
    vi.spyOn(SellerConnection, 'connect').mockReturnValueOnce(new Promise((resolve) => {
      resolveUnsigned = resolve;
    }));
    const raceConnect = secondClient.connect(SELLER_PEER_ID);
    await secondClient.sellers();
    resolveUnsigned(fakeUnsignedConn);
    await expect(raceConnect).rejects.toThrow(/requires signed SDP/i);
    expect(fakeUnsignedConn.close).toHaveBeenCalledOnce();

    await client.close();
    await secondClient.close();
  });

  it('settles SellerConnection.connect immediately on abort even when the signer never resolves', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
    });
    const hangingWallet = new Proxy(BUYER_WALLET, {
      get(target, prop, receiver) {
        if (prop === 'signMessage') {
          return () => new Promise<string>(() => {});
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const controller = new AbortController();
    const connectPromise = SellerConnection.connect(
      `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
      hangingWallet,
      harness.env,
      { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 10_000, signal: controller.signal },
    );
    await new Promise((r) => setTimeout(r, 10));
    const abortStart = Date.now();
    controller.abort(new Error('cancelled while awaiting signer'));
    await expect(connectPromise).rejects.toThrow(/cancelled while awaiting signer/);
    expect(Date.now() - abortStart).toBeLessThan(500);
    expect(harness.sentMessages).toHaveLength(0);
  });

  it('closes an opening signaling WebSocket on connect deadline and on late post-deadline open', async () => {
    // Case 1: WebSocket never emits open before connectTimeoutMs -> close() is called on deadline.
    let closedNeverOpen = 0;
    const sentNeverOpen: string[] = [];
    class HangingWebSocket implements WebSocketLike {
      binaryType = 'arraybuffer';
      readyState = 0;
      addEventListener(): void {}
      removeEventListener(): void {}
      send(data: string): void { sentNeverOpen.push(data); }
      close(): void {
        closedNeverOpen += 1;
        this.readyState = 3;
      }
    }

    await expect(
      SellerConnection.connect(
        `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
        BUYER_WALLET,
        {
          RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
          WebSocket: HangingWebSocket,
        },
        { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 25 },
      ),
    ).rejects.toThrow(/connection timeout/i);
    expect(closedNeverOpen).toBeGreaterThanOrEqual(1);
    expect(sentNeverOpen).toHaveLength(0);

    // Case 2: WebSocket emits open AFTER connectTimeoutMs expires -> late open closes socket and sends no hello.
    let lateWsInstance: LateOpenWebSocket | null = null;
    class LateOpenWebSocket implements WebSocketLike {
      binaryType = 'arraybuffer';
      readyState = 0;
      closeCount = 0;
      sent: string[] = [];
      private listeners = new Map<string, ((event: any) => void)[]>();
      constructor() {
        lateWsInstance = this;
      }
      addEventListener(type: string, listener: (event: any) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, listener: (event: any) => void): void {
        const list = this.listeners.get(type);
        if (!list) return;
        this.listeners.set(type, list.filter((l) => l !== listener));
      }
      send(data: string): void {
        this.sent.push(data);
      }
      close(): void {
        this.closeCount += 1;
        if (this.readyState === 1) {
          this.readyState = 3;
        }
      }
      emitLateOpen(): void {
        this.readyState = 1;
        for (const listener of [...(this.listeners.get('open') ?? [])]) {
          listener({});
        }
      }
    }

    await expect(
      SellerConnection.connect(
        `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
        BUYER_WALLET,
        {
          RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
          WebSocket: LateOpenWebSocket,
        },
        { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 25 },
      ),
    ).rejects.toThrow(/connection timeout/i);
    expect(lateWsInstance).not.toBeNull();
    const closesBeforeLateOpen = lateWsInstance!.closeCount;
    lateWsInstance!.emitLateOpen();
    await new Promise((r) => setTimeout(r, 10));
    expect(lateWsInstance!.closeCount).toBeGreaterThan(closesBeforeLateOpen);
    expect(lateWsInstance!.readyState).toBe(3);
    expect(lateWsInstance!.sent).toHaveLength(0);

    // Case 3: Date.now() jumps forward between connect() entry and WebSocket construction AND
    // open races same-tick with abort -> single deadlineTimer / abort always closes the socket.
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    let raceWsInstance: RaceOpenWebSocket | null = null;
    class RaceOpenWebSocket implements WebSocketLike {
      binaryType = 'arraybuffer';
      readyState = 0;
      closeCount = 0;
      sent: string[] = [];
      private listeners = new Map<string, ((event: any) => void)[]>();
      constructor() {
        // Advance wall clock by 1ms inside constructor (simulating Date.now() jump past tiny timeout).
        fakeNow += 50;
        raceWsInstance = this;
      }
      addEventListener(type: string, listener: (event: any) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, listener: (event: any) => void): void {
        const list = this.listeners.get(type);
        if (!list) return;
        this.listeners.set(type, list.filter((l) => l !== listener));
      }
      send(data: string): void { this.sent.push(data); }
      close(): void {
        this.closeCount += 1;
        this.readyState = 3;
      }
      emitOpen(): void {
        this.readyState = 1;
        for (const listener of [...(this.listeners.get('open') ?? [])]) {
          listener({});
        }
      }
    }
    try {
      // 3a: Date.now() jumps past connectTimeoutMs between connect() entry and WebSocket construction,
      //     and connect times out via the single deadlineTimer -> ws.close() is ALWAYS called.
      raceWsInstance = null;
      await expect(
        SellerConnection.connect(
          `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
          BUYER_WALLET,
          {
            RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
            WebSocket: RaceOpenWebSocket,
          },
          { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 25 },
        ),
      ).rejects.toThrow(/connection timeout/i);
      expect(raceWsInstance).not.toBeNull();
      expect(raceWsInstance!.closeCount).toBeGreaterThanOrEqual(1);
      expect(raceWsInstance!.sent).toHaveLength(0);

      // 3b: Same-tick open immediately followed by abort: socket resolves and is closed without sending hello.
      raceWsInstance = null;
      const controller = new AbortController();
      const pending = SellerConnection.connect(
        `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
        BUYER_WALLET,
        {
          RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
          WebSocket: RaceOpenWebSocket,
        },
        { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 25, signal: controller.signal },
      );
      expect(raceWsInstance).not.toBeNull();
      raceWsInstance!.emitOpen();
      controller.abort(new Error('same-tick abort'));
      await expect(pending).rejects.toThrow(/same-tick abort/);
      expect(raceWsInstance!.closeCount).toBeGreaterThanOrEqual(1);
      expect(raceWsInstance!.sent).toHaveLength(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps a retired unsigned session async frame error from closing its signed replacement', async () => {
    let attempt = 0;
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      attempt += 1;
      if (attempt === 1) {
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
      } else {
        const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
      }
    });

    const onError = vi.fn();
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      onError,
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness.env,
    });

    // 1. Open unsigned legacy session first.
    await client.connect(SELLER_PEER_ID);
    const oldWiring = await client.requireSession(SELLER_PEER_ID);
    expect(oldWiring.conn.authenticatedSdp).toBe(false);

    // 2. Start an in-flight async frame handler on the old session that will reject later.
    let rejectOldFrame!: (err: Error) => void;
    vi.spyOn(oldWiring.proxyMux, 'handleFrame').mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => { rejectOldFrame = reject; }),
    );
    oldWiring.conn.onFrame({
      type: MessageType.HttpResponse,
      messageId: 1,
      payload: encodeFrame({ type: MessageType.HttpResponse, messageId: 1, payload: new Uint8Array([1, 2, 3]) }),
    });

    // 3. Upgrade to a signed replacement session while the old async handler is still pending.
    await client.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    const replacementWiring = await client.requireSession(SELLER_PEER_ID, [CONNECTION_CAPABILITY_SIGNED_SDP_V1]);
    expect(replacementWiring).not.toBe(oldWiring);
    expect(replacementWiring.conn.isOpen).toBe(true);
    expect(replacementWiring.conn.authenticatedSdp).toBe(true);

    // 4. Now reject the retired session's in-flight async handler.
    rejectOldFrame(new Error('retired session async failure'));
    await new Promise((r) => setTimeout(r, 20));

    // Replacement stays open and healthy, and onError is NOT triggered for the retired session.
    expect(onError).not.toHaveBeenCalled();
    expect(replacementWiring.conn.isOpen).toBe(true);
    const stillActive = await client.requireSession(SELLER_PEER_ID, [CONNECTION_CAPABILITY_SIGNED_SDP_V1]);
    expect(stillActive).toBe(replacementWiring);
    expect(harness.connectionCount()).toBe(2);

    // 5. Late dc.onmessage frames (Ping and payment/proxy frames) on the retired closed session
    //    are ignored without throwing on Ping or invoking paymentMux/proxyMux.
    const pingFrame = encodeFrame({ type: MessageType.Ping, messageId: 9, payload: new Uint8Array(8) });
    const paymentFrame = encodeFrame({ type: MessageType.PaymentRequired, messageId: 10, payload: new Uint8Array([1, 2]) });
    const oldHandleMessage = (oldWiring.conn as unknown as { handleMessage(data: ArrayBuffer): void });
    const replacementFrameSpy = vi.spyOn(replacementWiring.proxyMux, 'handleFrame');
    expect(() => oldHandleMessage.handleMessage(pingFrame.buffer as ArrayBuffer)).not.toThrow();
    expect(() => oldHandleMessage.handleMessage(paymentFrame.buffer as ArrayBuffer)).not.toThrow();
    expect(replacementFrameSpy).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(replacementWiring.conn.isOpen).toBe(true);
    await client.close();
  });

  it('matches canonical announcedPrice between seller billing and verified browser discovery even when relay omits JSON billing', async () => {
    const sellerIdentity = identityFromPrivateKeyHex('11'.repeat(32));
    const dht = new DHTNode({ peerId: sellerIdentity.peerId, port: 0, bootstrapNodes: [] });
    vi.spyOn(dht, 'announce').mockResolvedValue();

    const rawPriceUsd = 1.23456749;
    const canonicalPriceUsd = announcedPrice(rawPriceUsd);
    const pricingEntry = {
      defaults: { inputUsdPerMillion: 49.999999, outputUsdPerMillion: 2 },
      services: { 'veo-3': { inputUsdPerMillion: 49.999999, outputUsdPerMillion: 2 } },
    };
    const unitBillingModels = {
      'veo-3': {
        'venice-video': {
          version: 1 as const,
          components: [{ unit: 'video_generations' as const, priceUsd: rawPriceUsd }],
        },
      },
    };

    const announcer = new PeerAnnouncer({
      identity: sellerIdentity,
      dht,
      providers: [{
        provider: 'video-provider',
        services: ['veo-3'],
        serviceApiProtocols: { 'veo-3': ['venice-video'] },
        serviceUnitBillingModels: unitBillingModels,
        maxConcurrency: 4,
        pricing: pricingEntry,
      }],
      region: 'us-east-1',
      pricing: new Map([['video-provider', pricingEntry]]),
      reannounceIntervalMs: 60_000,
      signalingPort: 6882,
    });
    await announcer.announce();

    const signedLatest = announcer.getLatestMetadata()!;
    const signedBody = encodeMetadataForSigning(signedLatest);
    const signedBytes = appendMetadataSignature(signedBody, signData(sellerIdentity.wallet, signedBody));

    // Seller-side handler computes the one-off channel plan from the configured provider.
    const mockProvider = {
      name: 'video-provider',
      services: ['veo-3'],
      pricing: pricingEntry,
      serviceApiProtocols: { 'veo-3': ['venice-video' as const] },
      serviceUnitBillingModels: unitBillingModels,
      maxConcurrency: 4,
      handleRequest: vi.fn(),
      getCapacity: () => ({ current: 0, max: 4 }),
    };
    const sellerHandler = new SellerRequestHandler({
      identity: sellerIdentity,
      providers: [mockProvider],
      sellerPaymentManager: null,
      sessionTracker: null,
      channelsClient: null,
      announcer,
      emit: () => true,
    });
    const billingContext = {
      sellerPeerId: sellerIdentity.peerId,
      provider: 'video-provider',
      service: 'veo-3',
      serviceApiProtocol: 'venice-video' as const,
    };
    const billingUsage = { units: { video_generations: 1 } };
    const sellerModel = sellerHandler.resolveProviderUnitBillingModel(mockProvider, billingContext)!;
    const sellerCost = estimateUnitRequestCost(sellerModel, billingContext, billingUsage);
    expect(sellerCost).toBe(1_234_568n);
    const sellerPlan = computeOneOffChannelPlan(sellerCost, 5_000_000n, 2_000n);

    // Relay omits serviceUnitBillingModels from the unauthenticated JSON peer entry while
    // serving the signed wire bytes in rawMetadata; browser must rely solely on verified bytes.
    const strippedRelayJson = structuredClone(signedLatest);
    delete strippedRelayJson.providers[0]!.serviceUnitBillingModels;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      peers: [strippedRelayJson],
      rawMetadata: {
        [sellerIdentity.peerId]: Buffer.from(signedBytes).toString('base64'),
      },
      static: [],
      updatedAt: new Date().toISOString(),
    }), { status: 200 }));

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const sellers = await client.sellers();
    expect(sellers).toHaveLength(1);
    const summary = sellers[0]!;
    const browserModel = summary.providerServiceUnitBillingModels?.['video-provider']?.services['veo-3']?.['venice-video']!;
    expect(browserModel).toBeDefined();
    expect(browserModel.components[0]!.priceUsd).toBe(canonicalPriceUsd);
    const browserCost = estimateUnitRequestCost(browserModel, billingContext, billingUsage);
    expect(browserCost).toBe(sellerCost);
    expect(computeOneOffChannelPlan(browserCost, 5_000_000n, 2_000n)).toEqual(sellerPlan);
    await client.close();
  });

  it('selects a fresher cached variant from rawMetadataVariants when primary exceeds buyer maxAnnouncementAgeMs', async () => {
    const now = Date.now();
    const v20Doc = makeSignedMetadata(SELLER_WALLET, { version: 20, timestamp: now - 10 * 60_000 });
    const v19Doc = makeSignedMetadata(SELLER_WALLET, { version: 19, timestamp: now - 2 * 60_000 });
    const toRawB64 = (doc: PeerMetadata): string => {
      const body = encodeMetadataForSigning(doc);
      const sig = Buffer.from(doc.signature, 'hex');
      return Buffer.from(appendMetadataSignature(body, new Uint8Array(sig))).toString('base64');
    };
    const v20B64 = toRawB64(v20Doc);
    const v19B64 = toRawB64(v19Doc);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      peers: [v20Doc],
      rawMetadata: { [SELLER_PEER_ID]: v20B64 },
      rawMetadataVariants: { [SELLER_PEER_ID]: [v20B64, v19B64] },
      static: [],
      updatedAt: new Date(now).toISOString(),
    }), { status: 200 }));

    // Buyer enforces an 8-minute freshness window: v20 (10m old) fails freshness, so v19 (2m old) is selected!
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      maxAnnouncementAgeMs: 8 * 60_000,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const sellers = await client.sellers();
    expect(sellers).toHaveLength(1);
    expect(sellers[0]!.peerId).toBe(SELLER_PEER_ID);
    expect(sellers[0]!.metadata?.version).toBe(19);
    expect(sellers[0]!.metadata?.timestamp).toBe(v19Doc.timestamp);
    await client.close();

    // When primary rawMetadata is absent (JSON-only v20), do NOT downgrade to an older v12 variant
    // while primary v20 JSON verifies and meets freshness; fall back to v12 only if v20 fails freshness.
    const freshV20Json = makeSignedMetadata(SELLER_WALLET, { version: 20, timestamp: now - 5 * 60_000 });
    const freshV12Doc = makeSignedMetadata(SELLER_WALLET, { version: 12, timestamp: now - 2 * 60_000 });
    const v12B64 = toRawB64(freshV12Doc);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      peers: [freshV20Json],
      rawMetadataVariants: { [SELLER_PEER_ID]: [v12B64] },
      static: [],
      updatedAt: new Date(now).toISOString(),
    }), { status: 200 }));

    const defaultClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const defaultSellers = await defaultClient.sellers();
    expect(defaultSellers).toHaveLength(1);
    expect(defaultSellers[0]!.metadata?.version).toBe(20);
    await defaultClient.close();

    const strictClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      maxAnnouncementAgeMs: 3 * 60_000,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const strictSellers = await strictClient.sellers();
    expect(strictSellers).toHaveLength(1);
    expect(strictSellers[0]!.metadata?.version).toBe(12);
    await strictClient.close();
  });

  it('drops relay-tampered PeerMetadata (altered pricing or peerId) and keeps verified entries', async () => {
    const validSeller = makeSignedMetadata(SELLER_WALLET);
    const codeUnitWallet = new Wallet('0x' + '44'.repeat(32));
    const codeUnitSeller = makeSignedMetadata(codeUnitWallet, {}, 'code-unit');

    const tamperedPricing = structuredClone(makeSignedMetadata(MITM_WALLET));
    tamperedPricing.providers[0]!.defaultPricing.inputUsdPerMillion = 999;

    const impersonatedPeerId: PeerMetadata = {
      ...makeSignedMetadata(MITM_WALLET),
      peerId: toPeerId('99'.repeat(20)),
    };

    const unsignedForged: PeerMetadata = {
      ...validSeller,
      peerId: toPeerId('88'.repeat(20)),
      signature: '00'.repeat(65),
    };

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      peers: [validSeller, codeUnitSeller, tamperedPricing, impersonatedPeerId, unsignedForged],
      static: [],
      updatedAt: new Date().toISOString(),
    }), { status: 200 }));

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });

    const sellers = await client.sellers();
    expect(sellers.map((s) => s.peerId).sort()).toEqual([
      SELLER_PEER_ID,
      toPeerId(codeUnitWallet.address.slice(2).toLowerCase()),
    ].sort());
    await client.close();
  });

  it('verifies cross-locale announcements via rawMetadata bytes, JSON insertion order, and explicit legacy locales', async () => {
    const swedishCollator = new Intl.Collator('sv-SE');
    const englishCollator = new Intl.Collator('en-US');
    const crossLocaleDoc: PeerMetadata = {
      peerId: SELLER_PEER_ID,
      version: 12,
      region: 'eu-north-1',
      timestamp: Date.now(),
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
      providers: [{
        provider: 'openai',
        services: ['a', 'Z', 'ä'],
        defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
        // Insertion order matches Swedish collation (a, Z, ä).
        servicePricing: {
          a: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          Z: { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
          ä: { inputUsdPerMillion: 5, outputUsdPerMillion: 6 },
        },
        maxConcurrency: 4,
        currentLoad: 0,
      }],
      signature: '',
    };

    // Seller signs under Swedish collation (a, Z, ä).
    const localeSpy = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, other: string) {
      return swedishCollator.compare(this, other);
    });
    const swedishBody = encodeMetadataForSigning(crossLocaleDoc);
    const sigBytes = signData(SELLER_WALLET, swedishBody);
    const signedDoc: PeerMetadata = { ...crossLocaleDoc, signature: bytesToHex(sigBytes) };
    const rawWire = new Uint8Array(swedishBody.length + sigBytes.length);
    rawWire.set(swedishBody, 0);
    rawWire.set(sigBytes, swedishBody.length);

    // Browser runs English collation (a, ä, Z); code-unit is (Z, a, ä). Neither matches Swedish.
    localeSpy.mockImplementation(function (this: string, other: string) {
      return englishCollator.compare(this, other);
    });

    // 1. JSON-only older relay whose JSON preserves the seller's insertion order (a, Z, ä) verifies via preserve order.
    expect(verifyAndDecodeMetadata(signedDoc)?.peerId).toBe(SELLER_PEER_ID);

    // 2. JSON-only older relay whose JSON keys were shuffled (ä, a, Z) verifies AUTOMATICALLY by default (no legacyMetadataLocales required).
    const reorderedJsonDoc: PeerMetadata = {
      ...signedDoc,
      providers: [{
        ...signedDoc.providers[0]!,
        servicePricing: {
          ä: { inputUsdPerMillion: 5, outputUsdPerMillion: 6 },
          a: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          Z: { inputUsdPerMillion: 3, outputUsdPerMillion: 4 },
        },
      }],
    };
    expect(verifyAndDecodeMetadata(reorderedJsonDoc)?.peerId).toBe(SELLER_PEER_ID);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      peers: [reorderedJsonDoc],
      static: [],
      updatedAt: new Date().toISOString(),
    }), { status: 200 }));
    const defaultCrossLocaleClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    expect((await defaultCrossLocaleClient.sellers()).map((s) => s.peerId)).toEqual([SELLER_PEER_ID]);
    await defaultCrossLocaleClient.close();

    // 3. Upgraded relay carrying rawMetadata verifies exact wire bytes without legacyMetadataLocales, and rejects tampered raw bytes.
    const tamperedRaw = new Uint8Array(rawWire);
    tamperedRaw[tamperedRaw.length - 70] ^= 0xff;
    const tamperedWallet = new Wallet('0x' + '77'.repeat(32));
    const tamperedPeerId = toPeerId(tamperedWallet.address.slice(2).toLowerCase());
    const tamperedDoc = { ...reorderedJsonDoc, peerId: tamperedPeerId };

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      peers: [reorderedJsonDoc, tamperedDoc],
      rawMetadata: {
        [SELLER_PEER_ID]: Buffer.from(rawWire).toString('base64'),
        [tamperedPeerId]: Buffer.from(tamperedRaw).toString('base64'),
      },
      static: [],
      updatedAt: new Date().toISOString(),
    }), { status: 200 }));

    const rawClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const sellers = await rawClient.sellers();
    expect(sellers.map((s) => s.peerId)).toEqual([SELLER_PEER_ID]);
    expect(sellers[0]!.providerPricing?.openai?.services?.['ä']).toEqual({
      inputUsdPerMillion: 5,
      outputUsdPerMillion: 6,
    });
    await rawClient.close();
  });

  it('strips relay-injected unsigned fields from validly signed metadata', async () => {
    const validV12 = makeSignedMetadata(SELLER_WALLET);
    const withSmuggledHealth = structuredClone(validV12);
    // v12 does not sign serviceHealth (introduced in v13); a relay must not smuggle it.
    withSmuggledHealth.providers[0]!.serviceHealth = {
      'test-1.1-alpha': { status: 'failing', reason: 'timeout' },
    };

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      peers: [withSmuggledHealth],
      static: [],
      updatedAt: new Date().toISOString(),
    }), { status: 200 }));

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });

    const sellers = await client.sellers();
    expect(sellers).toHaveLength(1);
    expect(sellers[0]!.providerServiceHealth).toBeUndefined();
    expect(sellers[0]!.metadata?.providers[0]?.serviceHealth).toBeUndefined();
    await client.close();
  });

  it('enforces signed SDP when requireSecureTransport is true or seller advertises signed-sdp', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP });
    });

    const strictClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false, requireSecureTransport: true },
      env: harness.env,
    });
    await expect(strictClient.connect(SELLER_PEER_ID)).rejects.toThrow(/unsigned SDP/i);
    await strictClient.close();

    const capabilityClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness.env,
    });
    await expect(
      capabilityClient.connect({
        peerId: SELLER_PEER_ID,
        providers: [],
        capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
      }),
    ).rejects.toThrow(/unsigned SDP/i);
    await capabilityClient.close();
  });

  it('does not record a nonce in the replay guard when SDP signature verification fails', async () => {
    const guard = new SdpNonceReplayGuard();
    const valid = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
    const badSig = { ...valid, sig: 'ab'.repeat(65) };

    const badResult = await verifySdpAuthEnvelope({
      auth: badSig,
      expectedPeerId: SELLER_PEER_ID,
      descriptionType: 'answer',
      sdp: ANSWER_SDP,
      replayGuard: guard,
    });
    expect(badResult.ok).toBe(false);

    const goodResult = await verifySdpAuthEnvelope({
      auth: valid,
      expectedPeerId: SELLER_PEER_ID,
      descriptionType: 'answer',
      sdp: ANSWER_SDP,
      replayGuard: guard,
    });
    expect(goodResult.ok).toBe(true);
  });

  it('drops stale and far-future signed PeerMetadata even when relay forges a fresh updatedAt', async () => {
    const now = Date.now();
    const freshSeller = makeSignedMetadata(SELLER_WALLET, { timestamp: now - 60_000 });
    const staleWallet = new Wallet('0x' + '55'.repeat(32));
    const staleSeller = makeSignedMetadata(staleWallet, { timestamp: now - 31 * 60_000 });
    const futureWallet = new Wallet('0x' + '66'.repeat(32));
    const futureSeller = makeSignedMetadata(futureWallet, { timestamp: now + 6 * 60_000 });

    const mockFetch = () => new Response(JSON.stringify({
      peers: [freshSeller, staleSeller, futureSeller],
      static: [],
      updatedAt: new Date(now).toISOString(),
    }), { status: 200 });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => mockFetch());

    const defaultClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const defaultSellers = await defaultClient.sellers();
    expect(defaultSellers.map((s) => s.peerId)).toEqual([SELLER_PEER_ID]);
    await defaultClient.close();

    // Custom freshness bounds are respected.
    const strictClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      maxAnnouncementAgeMs: 10_000,
      maxFutureSkewMs: 10_000,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    expect(await strictClient.sellers()).toEqual([]);
    await strictClient.close();
  });

  it('ignores queued and late relay signaling frames once the DataChannel is open', async () => {
    let onOpenTriggered = false;
    const harness = createSignalingHarness(
      (_offer, _send, relay) => {
        const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
        // Coalesce a valid signed answer with a queued malicious unsigned SDP and a refusal.
        relay.sendBatch([
          { type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth },
          { type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP },
          { type: 'refused', reason: 'post-open-attack' },
        ]);
      },
      {
        channelOpen: 'sync',
        afterChannelOpen: (relay) => {
          onOpenTriggered = true;
          // Inject an additional late frame while the signaling socket is still open.
          relay.send({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP });
        },
      },
    );

    const conn = await SellerConnection.connect(
      `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
      BUYER_WALLET,
      harness.env,
      { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 2_000 },
    );

    const onClose = vi.fn();
    conn.onClose = onClose;
    // Let all queued applyQueue continuations drain.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(onOpenTriggered).toBe(true);
    expect(conn.isOpen).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    conn.close();
  });
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
