import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import {
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  CONNECTION_CAPABILITY_SIGNED_SDP_V1,
  MessageType,
  buildConnectionAuthPayload,
  encodeFrame,
  toPeerId,
  verifyUtf8,
} from '@antseed/protocol';
import {
  buildSdpAuthEnvelope as nodeBuildSdpAuthEnvelope,
  verifyConnectionAuthEnvelope as nodeVerifyConnectionAuthEnvelope,
  verifySdpAuthEnvelope as nodeVerifySdpAuthEnvelope,
} from '../../node/src/p2p/connection-auth.js';
import { AntseedWebClient } from './client.js';
import { SellerConnection } from './connection.js';
import { SdpNonceReplayGuard, verifySdpAuthEnvelope } from './identity.js';
import { SignalingSocket, type SignalingMessage, type WebSocketLike } from './signaling.js';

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
          if (lastRelay) options.afterChannelOpen?.(lastRelay);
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
  it('sends v2 capability-bound hello when helloAuthVersion is 2 and signed SDP offer verified by @antseed/node', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, helloAuthVersion: 2 },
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

    // Explicit requireSignedSdp: true sends v1 hello by default and fails closed on unsigned SDP.
    const strictHarness = createV1OnlyHarness();
    const strictClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: true },
      env: strictHarness.env,
    });
    await expect(strictClient.connect(SELLER_PEER_ID)).rejects.toThrow(/unsigned SDP/i);
    expect(strictHarness.connectionCount()).toBe(1);
    await strictClient.close();

    // Advertised signed-sdp capability enforces signed SDP and forbids unsigned downgrade.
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
    ).rejects.toThrow(/unsigned SDP/i);
    expect(capHarness.connectionCount()).toBe(1);
    await capClient.close();

    // Explicit helloAuthVersion: 2 sends v2 hello, fails against a v1-only seller, and NEVER downgrades.
    const v2Harness = createV1OnlyHarness();
    const v2Client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: true, helloAuthVersion: 2 },
      env: v2Harness.env,
    });
    await expect(v2Client.connect(SELLER_PEER_ID)).rejects.toThrow(/v1-only seller rejected v2 hello/);
    expect(v2Harness.connectionCount()).toBe(1);
    await v2Client.close();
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

  it.each([
    {
      name: 'strict mode with signed final answer',
      requireSignedSdp: true,
      finalSigned: true,
      expectedAuth: true,
      expectedError: null,
    },
    {
      name: 'legacy mode with unsigned final answer',
      requireSignedSdp: false,
      finalSigned: false,
      expectedAuth: false,
      expectedError: null,
    },
    {
      name: 'strict mode with unsigned final answer',
      requireSignedSdp: true,
      finalSigned: false,
      expectedAuth: null,
      expectedError: /unsigned SDP/i,
    },
  ])('waits for the final SDP answer before resolving when the DataChannel opens on pranswer ($name)', async ({
    requireSignedSdp,
    finalSigned,
    expectedAuth,
    expectedError,
  }) => {
    let activeRelay: RelayResponder | null = null;
    const harness = createSignalingHarness((_offer, _send, relay) => {
      activeRelay = relay;
      const pranswerAuth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'pranswer', PRANSWER_SDP);
      relay.send({ type: 'sdp', descriptionType: 'pranswer', sdp: PRANSWER_SDP, auth: pranswerAuth });
    });

    let settled = false;
    const connPromise = SellerConnection.connect(
      `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
      BUYER_WALLET,
      harness.env,
      { sellerPeerId: SELLER_PEER_ID, requireSignedSdp, connectTimeoutMs: 2_000 },
    );
    const trackedPromise = connPromise.then(
      (conn) => {
        settled = true;
        return conn;
      },
      (err: unknown) => {
        settled = true;
        throw err;
      },
    );

    await waitForCondition(() => harness.appliedRemoteDescriptions.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);

    const finalMsg = finalSigned
      ? {
          type: 'sdp',
          descriptionType: 'answer',
          sdp: ANSWER_SDP,
          auth: nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP),
        }
      : { type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP };
    activeRelay!.send(finalMsg);

    if (expectedError) {
      await expect(trackedPromise).rejects.toThrow(expectedError);
      return;
    }

    const conn = await trackedPromise;
    expect(conn.isOpen).toBe(true);
    expect(conn.authenticatedSdp).toBe(expectedAuth);
    expect(harness.appliedRemoteDescriptions.map((d) => d.type)).toEqual(['pranswer', 'answer']);
    conn.close();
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

  it('does not reuse an open unsigned legacy session when stricter policy requires signed SDP', async () => {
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

    // Delay ONLY the first (legacy) hello signature until after the signed replacement starts.
    let releaseLegacySign!: () => void;
    let legacySignStarted = false;
    let pausedLegacyNonce = '';
    const delayedWallet = new Proxy(BUYER_WALLET, {
      get(target, prop, receiver) {
        if (prop === 'signMessage') {
          return async (message: string | Uint8Array) => {
            if (!legacySignStarted && typeof message === 'string' && message.startsWith('antseed-msg-v1:hello|')) {
              legacySignStarted = true;
              pausedLegacyNonce = message.split('|')[3] ?? '';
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
    // Only the strict replacement's hello ever reached the seller; the cancelled legacy hello was never sent.
    expect(receivedHellos).toHaveLength(1);
    expect((receivedHellos[0]!.auth as { nonce?: string }).nonce).not.toBe(pausedLegacyNonce);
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
    expect(harness.sentMessages.filter((m) => m.type === 'hello')).toHaveLength(2);
    await client.close();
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

    const fakeRtc = createSignalingHarness(() => {}).env.RTCPeerConnection;
    await expect(
      SellerConnection.connect(
        `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
        BUYER_WALLET,
        {
          RTCPeerConnection: fakeRtc,
          WebSocket: HangingWebSocket,
        },
        { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 25 },
      ),
    ).rejects.toThrow(/connection timeout/i);
    expect(closedNeverOpen).toBeGreaterThanOrEqual(1);
    expect(sentNeverOpen).toHaveLength(0);

    class ControlledWebSocket implements WebSocketLike {
      binaryType = 'arraybuffer';
      readyState = 0;
      closeCount = 0;
      sent: string[] = [];
      private listeners = new Map<string, ((event: any) => void)[]>();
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
        this.readyState = 3;
      }
      emitOpen(): void {
        this.readyState = 1;
        for (const listener of [...(this.listeners.get('open') ?? [])]) {
          listener({});
        }
      }
    }

    // Case 2: WebSocket emits open AFTER connectTimeoutMs expires -> late open closes socket and sends no hello.
    let lateWsInstance: LateOpenWebSocket | null = null;
    class LateOpenWebSocket extends ControlledWebSocket {
      constructor() {
        super();
        lateWsInstance = this;
      }
      override close(): void {
        this.closeCount += 1;
        if (this.readyState === 1) {
          this.readyState = 3;
        }
      }
    }

    await expect(
      SellerConnection.connect(
        `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
        BUYER_WALLET,
        {
          RTCPeerConnection: fakeRtc,
          WebSocket: LateOpenWebSocket,
        },
        { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 25 },
      ),
    ).rejects.toThrow(/connection timeout/i);
    expect(lateWsInstance).not.toBeNull();
    const closesBeforeLateOpen = lateWsInstance!.closeCount;
    lateWsInstance!.emitOpen();
    await new Promise((r) => setTimeout(r, 10));
    expect(lateWsInstance!.closeCount).toBeGreaterThan(closesBeforeLateOpen);
    expect(lateWsInstance!.readyState).toBe(3);
    expect(lateWsInstance!.sent).toHaveLength(0);

    // Case 3: Same-tick open immediately followed by abort: socket resolves and is closed without sending hello.
    let raceWsInstance: RaceOpenWebSocket | null = null;
    class RaceOpenWebSocket extends ControlledWebSocket {
      constructor() {
        super();
        raceWsInstance = this;
      }
    }
    const controller = new AbortController();
    const pending = SellerConnection.connect(
      `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
      BUYER_WALLET,
      {
        RTCPeerConnection: fakeRtc,
        WebSocket: RaceOpenWebSocket,
      },
      { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 2_000, signal: controller.signal },
    );
    await waitForCondition(() => raceWsInstance !== null);
    raceWsInstance!.emitOpen();
    controller.abort(new Error('same-tick abort'));
    await expect(pending).rejects.toThrow(/same-tick abort/);
    expect(raceWsInstance!.closeCount).toBeGreaterThanOrEqual(1);
    expect(raceWsInstance!.sent).toHaveLength(0);
  });

  it('fails fast when signaling closes on the same tick as open or while signing hello', async () => {
    const fakeRtc = createSignalingHarness(() => {}).env.RTCPeerConnection;
    // 1. Same-tick close right after open (as happens in Node `ws` when relay TCP dial fails immediately).
    class ImmediateCloseAfterOpenWs implements WebSocketLike {
      binaryType = 'arraybuffer';
      readyState = 0;
      private listeners = new Map<string, ((event: any) => void)[]>();
      constructor() {
        queueMicrotask(() => {
          this.readyState = 1;
          for (const l of [...(this.listeners.get('open') ?? [])]) l({});
          this.readyState = 3;
          for (const l of [...(this.listeners.get('close') ?? [])]) l({ code: 1011, reason: 'seller: ECONNREFUSED' });
        });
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
      send(): void {}
      close(): void { this.readyState = 3; }
    }

    const start1 = Date.now();
    await expect(
      SellerConnection.connect(
        `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
        BUYER_WALLET,
        {
          RTCPeerConnection: fakeRtc,
          WebSocket: ImmediateCloseAfterOpenWs,
        },
        { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 10_000 },
      ),
    ).rejects.toThrow(/1011 seller: ECONNREFUSED/);
    expect(Date.now() - start1).toBeLessThan(500);

    // 2. Relay closes the WebSocket while buildHelloEnvelope() is awaiting signer.signMessage().
    let openWs: SlowSignWs | null = null;
    class SlowSignWs implements WebSocketLike {
      binaryType = 'arraybuffer';
      readyState = 0;
      private listeners = new Map<string, ((event: any) => void)[]>();
      constructor() {
        openWs = this;
        queueMicrotask(() => {
          this.readyState = 1;
          for (const l of [...(this.listeners.get('open') ?? [])]) l({});
        });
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
      send(): void {}
      close(code = 1000, reason = ''): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        for (const l of [...(this.listeners.get('close') ?? [])]) l({ code, reason });
      }
    }

    let signStarted = false;
    const slowWallet = new Proxy(BUYER_WALLET, {
      get(target, prop, receiver) {
        if (prop === 'signMessage') {
          return (message: string | Uint8Array) => {
            if (typeof message === 'string' && message.startsWith('antseed-msg-v1:hello|')) {
              signStarted = true;
              return new Promise<string>(() => {});
            }
            return target.signMessage(message);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const start2 = Date.now();
    const pending = SellerConnection.connect(
      `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
      slowWallet,
      {
        RTCPeerConnection: fakeRtc,
        WebSocket: SlowSignWs,
      },
      { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 10_000 },
    );
    await waitForCondition(() => signStarted);
    openWs!.close(1011, 'seller unreachable');
    await expect(pending).rejects.toThrow(/1011 seller unreachable/);
    expect(Date.now() - start2).toBeLessThan(500);
  });

  it('does not mark authenticatedSdp when an unsigned pranswer precedes a signed final answer', async () => {
    const harness = createSignalingHarness(
      (_offer, _send, relay) => {
        const finalAuth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
        relay.sendBatch([
          { type: 'sdp', descriptionType: 'pranswer', sdp: PRANSWER_SDP },
          { type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth: finalAuth },
        ]);
      },
    );

    const conn = await SellerConnection.connect(
      `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
      BUYER_WALLET,
      harness.env,
      { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: false, connectTimeoutMs: 2_000 },
    );
    expect(conn.isOpen).toBe(true);
    expect(conn.authenticatedSdp).toBe(false);
    conn.close();
  });

  it('enforces signed SDP when advertised only on peer.metadata.capabilities', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP });
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness.env,
    });

    await expect(
      client.connect(SELLER_PEER_ID, {
        metadata: {
          peerId: SELLER_PEER_ID,
          version: 12,
          region: 'us-east-1',
          timestamp: Date.now(),
          signature: '',
          capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
          providers: [],
        },
      }),
    ).rejects.toThrow(/unsigned SDP/i);
    await client.close();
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

  it('keeps request muxes bound to the acquired connection across a concurrent signed-SDP upgrade', async () => {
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

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness.env,
    });

    await client.connect(SELLER_PEER_ID);
    const oldWiring = await client.requireSession(SELLER_PEER_ID);
    const oldSendSpy = vi.spyOn(oldWiring.proxyMux, 'sendProxyRequest');

    // Complete a verified signed-SDP upgrade in the exact window between BuyerRequestHandler's
    // getConnection() resolving (the 2nd requireSession call inside sendRequest) and
    // BuyerRequestHandler calling getMux(peerId, conn) / getVerificationMux(peerId, conn).
    let legacyCalls = 0;
    const origRequireSession = client.requireSession.bind(client);
    vi.spyOn(client, 'requireSession').mockImplementation(async (peerId, caps) => {
      const result = await origRequireSession(peerId, caps);
      if (caps === undefined && result === oldWiring) {
        legacyCalls += 1;
        if (legacyCalls === 2) {
          // Retire oldWiring and publish the verified signed replacement before getConnection() returns.
          await origRequireSession(SELLER_PEER_ID, [CONNECTION_CAPABILITY_SIGNED_SDP_V1]);
        }
      }
      return result;
    });

    // Request fails cleanly on the closed old connection rather than throwing TypeError or
    // routing onto the replacement session's muxes.
    const requestError = await client.sendRequest(
      { peerId: SELLER_PEER_ID },
      {
        requestId: 'req-concurrent-upgrade',
        method: 'POST',
        path: '/v1/messages',
        headers: {},
        body: new Uint8Array(),
      },
    ).catch((err: unknown) => err);

    expect(requestError).toBeInstanceOf(Error);
    expect(requestError).not.toBeInstanceOf(TypeError);
    expect((requestError as Error).message).toMatch(/cannot send in state|closed/i);
    expect(oldSendSpy).toHaveBeenCalledOnce();

    const active = await origRequireSession(SELLER_PEER_ID, [CONNECTION_CAPABILITY_SIGNED_SDP_V1]);
    expect(active).not.toBe(oldWiring);
    expect(active.conn.authenticatedSdp).toBe(true);
    expect(active.conn.isOpen).toBe(true);
    await client.close();
  });

  it('handles post-open and post-abort WebSocket error events without unhandled EventEmitter throws', async () => {
    // Model Node's `ws` WebSocket, which extends EventEmitter and throws synchronously if 'error'
    // is emitted with zero listeners attached.
    let activeEmitter: EmitterWebSocket | null = null;
    class EmitterWebSocket extends EventEmitter implements WebSocketLike {
      binaryType = 'arraybuffer';
      readyState = 0;
      constructor(_url: string) {
        super();
        activeEmitter = this;
        queueMicrotask(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.emit('open', {});
        });
      }
      addEventListener(type: string, listener: (event: any) => void): void {
        this.on(type, listener);
      }
      removeEventListener(type: string, listener: (event: any) => void): void {
        this.off(type, listener);
      }
      send(): void {}
      close(code = 1000, reason = ''): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit('close', { code, reason });
      }
    }

    // 1. Post-open error fails SignalingSocket cleanly via onClose (no uncaught 'error' throw).
    const socket = await SignalingSocket.connect('ws://relay.invalid/bridge/' + SELLER_PEER_ID, EmitterWebSocket);
    const closedReasons: string[] = [];
    socket.onClose = (reason) => closedReasons.push(reason);
    expect(() => activeEmitter!.emit('error', { message: 'ECONNRESET' })).not.toThrow();
    expect(closedReasons).toEqual(['ECONNRESET']);
    expect(activeEmitter!.readyState).toBe(3);

    // 2. Error emitted AFTER abort while still CONNECTING (common in Node `ws`) does not throw.
    let abortEmitter: EventEmitter | null = null;
    class HangingEmitterWebSocket extends EventEmitter implements WebSocketLike {
      binaryType = 'arraybuffer';
      readyState = 0;
      constructor() {
        super();
        abortEmitter = this;
      }
      addEventListener(type: string, listener: (event: any) => void): void {
        this.on(type, listener);
      }
      removeEventListener(type: string, listener: (event: any) => void): void {
        this.off(type, listener);
      }
      send(): void {}
      close(): void {
        this.readyState = 3;
      }
    }
    const controller = new AbortController();
    const pending = SignalingSocket.connect('ws://relay.invalid/bridge/' + SELLER_PEER_ID, HangingEmitterWebSocket, controller.signal);
    controller.abort(new Error('user aborted'));
    await expect(pending).rejects.toThrow(/user aborted/);
    expect(() => abortEmitter!.emit('error', new Error('WebSocket closed before established'))).not.toThrow();
  });

  it('handles seller refusal internally without adding refused to the public SignalingMessage union', async () => {
    // Compile-time guard: SignalingMessage must stay strictly the 'sdp' | 'candidate' union.
    const exhaustiveTypeLabel = (msg: SignalingMessage): string => {
      switch (msg.type) {
        case 'sdp':
          return msg.descriptionType;
        case 'candidate':
          return msg.mid;
      }
    };
    expect(exhaustiveTypeLabel({ type: 'candidate', candidate: 'c', mid: '0' })).toBe('0');

    // Direct SignalingSocket: refused triggers onRefused and onClose, never onMessage.
    let relayWs: RefusalWebSocket | null = null;
    class RefusalWebSocket implements WebSocketLike {
      binaryType = 'arraybuffer';
      readyState = 0;
      private listeners = new Map<string, ((event: any) => void)[]>();
      constructor() {
        relayWs = this;
        queueMicrotask(() => {
          this.readyState = 1;
          this.emit('open', {});
        });
      }
      addEventListener(type: string, listener: (event: any) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }
      send(): void {}
      close(code = 1000, reason = ''): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit('close', { code, reason });
      }
      emit(type: string, event: unknown): void {
        for (const l of this.listeners.get(type) ?? []) l(event);
      }
    }

    const sock = await SignalingSocket.connect('ws://relay.invalid/bridge/' + SELLER_PEER_ID, RefusalWebSocket);
    const onMessage = vi.fn();
    const onRefused = vi.fn();
    const onClose = vi.fn();
    sock.onMessage = onMessage;
    sock.onRefused = onRefused;
    sock.onClose = onClose;
    relayWs!.emit('message', { data: JSON.stringify({ type: 'refused', reason: 'seller at capacity' }) + '\n' });
    expect(onMessage).not.toHaveBeenCalled();
    expect(onRefused).toHaveBeenCalledWith('seller at capacity');
    expect(onClose).toHaveBeenCalledWith('seller at capacity');

    // Non-object JSON lines fail closed with malformed signaling line instead of dispatching to onMessage.
    const sock2 = await SignalingSocket.connect('ws://relay.invalid/bridge/' + SELLER_PEER_ID, RefusalWebSocket);
    const onMessage2 = vi.fn();
    const onClose2 = vi.fn();
    sock2.onMessage = onMessage2;
    sock2.onClose = onClose2;
    relayWs!.emit('message', { data: 'null\n' });
    expect(onMessage2).not.toHaveBeenCalled();
    expect(onClose2).toHaveBeenCalledWith('malformed signaling line');

    // End-to-end through SellerConnection.connect: surfaces exact seller refusal reason.
    const refusalHarness = createSignalingHarness(
      () => {},
      {
        onHello: (_hello, relay) => {
          relay.send({ type: 'refused', reason: 'This seller is at its connection limit.' });
        },
      },
    );
    await expect(
      SellerConnection.connect(
        `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
        BUYER_WALLET,
        refusalHarness.env,
        { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 2_000 },
      ),
    ).rejects.toThrow('This seller is at its connection limit.');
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

    // Concurrent duplicate verifications sharing a replay guard accept only one call.
    const concurrentValid = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
    const [r1, r2] = await Promise.all([
      verifySdpAuthEnvelope({
        auth: concurrentValid,
        expectedPeerId: SELLER_PEER_ID,
        descriptionType: 'answer',
        sdp: ANSWER_SDP,
        replayGuard: guard,
      }),
      verifySdpAuthEnvelope({
        auth: concurrentValid,
        expectedPeerId: SELLER_PEER_ID,
        descriptionType: 'answer',
        sdp: ANSWER_SDP,
        replayGuard: guard,
      }),
    ]);
    expect([r1.ok, r2.ok].filter(Boolean)).toHaveLength(1);
    expect([r1.reason, r2.reason].filter((r) => r === 'replayed sdp auth nonce')).toHaveLength(1);

    // Fallback SHA-256 works identically when crypto.subtle is unavailable (insecure HTTP contexts).
    const originalCrypto = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      value: { getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto) },
      configurable: true,
    });
    try {
      const noSubtleValid = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
      const res = await verifySdpAuthEnvelope({
        auth: noSubtleValid,
        expectedPeerId: SELLER_PEER_ID,
        descriptionType: 'answer',
        sdp: ANSWER_SDP,
        replayGuard: guard,
      });
      expect(res.ok).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true });
    }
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

  it('preserves seller signed-SDP capability when connect() merges peer extras with different capabilities', async () => {
    // 1. Seller summary advertises signed SDP (no nested metadata) and peer extras specify a different capability.
    const unsignedHarness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP });
    });
    const strictClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: unsignedHarness.env,
    });

    await expect(
      strictClient.connect(
        {
          peerId: SELLER_PEER_ID,
          providers: [],
          capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
        },
        {
          capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
        },
      ),
    ).rejects.toThrow(/unsigned SDP/i);
    await strictClient.close();

    // 2. When the seller answers with a signed SDP, the returned session retains the capability union.
    const signedHarness = createSignalingHarness((_offer, sendFromRelay) => {
      const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
    });
    const unionClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: signedHarness.env,
    });

    const session = await unionClient.connect(
      {
        peerId: SELLER_PEER_ID,
        providers: [],
        capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
      },
      {
        capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
      },
    );
    expect(session.peer.capabilities).toEqual(
      expect.arrayContaining([
        CONNECTION_CAPABILITY_SIGNED_SDP_V1,
        CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
      ]),
    );
    session.close();
    await unionClient.close();
  });

  it('does not pin signed-SDP from unverified discovery claims before buyer-side verification succeeds', async () => {
    // 1. Legacy seller responds with unsigned SDP; bogus unverified relay claim fails only that attempt.
    const legacyHarness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
    });
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: legacyHarness.env,
    });

    await expect(
      client.connect({
        peerId: SELLER_PEER_ID,
        providers: [],
        capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
      }),
    ).rejects.toThrow(/unsigned SDP/i);

    // Subsequent call with corrected metadata (or bare peerId) succeeds without permanent poisoning.
    const correctedSession = await client.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [],
    });
    expect(correctedSession.peer.peerId).toBe(SELLER_PEER_ID);
    correctedSession.close();

    const bareSession = await client.connect(SELLER_PEER_ID);
    expect(bareSession.peer.peerId).toBe(SELLER_PEER_ID);
    bareSession.close();
    await client.close();

    // 2. Explicit strict client config remains fail-closed across every attempt.
    const strictClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: true },
      env: legacyHarness.env,
    });
    await expect(strictClient.connect(SELLER_PEER_ID)).rejects.toThrow(/unsigned SDP/i);
    await expect(strictClient.connect(SELLER_PEER_ID)).rejects.toThrow(/unsigned SDP/i);
    await strictClient.close();

    // 3. Once buyer-side verification DOES succeed, the peer IS pinned against unsigned downgrades.
    let verifiedAttempt = 0;
    const pinningHarness = createSignalingHarness((_offer, sendFromRelay) => {
      verifiedAttempt += 1;
      if (verifiedAttempt === 1) {
        const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
      } else {
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP });
      }
    });
    const pinningClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: pinningHarness.env,
    });
    const verifiedSession = await pinningClient.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    verifiedSession.close();
    await expect(pinningClient.connect(SELLER_PEER_ID)).rejects.toThrow(/unsigned SDP/i);
    await pinningClient.close();
  });

  it('cancels pending signed-SDP replacements on SellerSession.close(), disconnect(), and closeAll()', async () => {
    // 1. SellerSession.close() cancels a pending signed replacement so a late answer cannot publish it.
    let attempt1 = 0;
    let pendingRelay1: RelayResponder | null = null;
    const harness1 = createSignalingHarness((_offer, sendFromRelay, relay) => {
      attempt1 += 1;
      if (attempt1 === 1) {
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
      } else if (attempt1 === 2) {
        pendingRelay1 = relay;
      } else {
        const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
      }
    });
    const client1 = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness1.env,
    });

    const legacySession1 = await client1.connect(SELLER_PEER_ID);
    const upgradePromise1 = client1.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    await waitForCondition(() => pendingRelay1 !== null);

    legacySession1.close();
    const lateAuth1 = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
    pendingRelay1!.send({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth: lateAuth1 });

    await expect(upgradePromise1).rejects.toThrow(/disconnected|aborted/i);
    // No leaked live session was published from attempt 2; a fresh connect opens attempt 3.
    const freshAfterSessionClose = await client1.connect(SELLER_PEER_ID);
    expect(harness1.connectionCount()).toBe(3);
    freshAfterSessionClose.close();
    await client1.close();

    // 2. disconnect() rejects a pending attempt even when a fresh connect starts immediately afterward.
    let attempt2 = 0;
    let pendingRelay2: RelayResponder | null = null;
    const harness2 = createSignalingHarness((_offer, sendFromRelay, relay) => {
      attempt2 += 1;
      if (attempt2 === 1) {
        pendingRelay2 = relay;
      } else {
        const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
      }
    });
    const client2 = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness2.env,
    });

    const pendingConnect2 = client2.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    await waitForCondition(() => pendingRelay2 !== null);

    client2.disconnect(SELLER_PEER_ID);
    const replacementAfterDisconnect = client2.connect(SELLER_PEER_ID);
    const lateAuth2 = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
    pendingRelay2!.send({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth: lateAuth2 });

    await expect(pendingConnect2).rejects.toThrow(/disconnected|aborted/i);
    const live2 = await replacementAfterDisconnect;
    expect(live2.peer.peerId).toBe(SELLER_PEER_ID);
    expect(harness2.connectionCount()).toBe(2);
    await client2.close();

    // 3. closeAll() cancels pending signed replacements and leaves no session that can open afterward.
    let attempt3 = 0;
    let pendingRelay3: RelayResponder | null = null;
    const harness3 = createSignalingHarness((_offer, sendFromRelay, relay) => {
      attempt3 += 1;
      if (attempt3 === 1) {
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
      } else if (attempt3 === 2) {
        pendingRelay3 = relay;
      } else {
        const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
      }
    });
    const client3 = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness3.env,
    });

    await client3.connect(SELLER_PEER_ID);
    const upgradePromise3 = client3.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    await waitForCondition(() => pendingRelay3 !== null);

    client3.closeAll();
    const lateAuth3 = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
    pendingRelay3!.send({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth: lateAuth3 });

    await expect(upgradePromise3).rejects.toThrow(/disconnected|aborted/i);
    const freshAfterCloseAll = await client3.connect(SELLER_PEER_ID);
    expect(harness3.connectionCount()).toBe(3);
    freshAfterCloseAll.close();
    await client3.close();
  });

  it('keeps an active unsigned legacy session alive when an unverified relay summary claims signed SDP, while trusted strict policy fails closed', async () => {
    let answerMode: 'unsigned' | 'signed' = 'unsigned';
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      if (answerMode === 'unsigned') {
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
      } else {
        const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
        sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
      }
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: harness.env,
    });

    // 1. Active unsigned session to a legacy seller.
    const legacySession = await client.connect(SELLER_PEER_ID);
    const activeWiring = await client.requireSession(SELLER_PEER_ID);
    expect(activeWiring.conn.isOpen).toBe(true);
    expect(activeWiring.conn.authenticatedSdp).toBe(false);
    expect(harness.connectionCount()).toBe(1);

    // 2. Spoofed/unverified relay summary claims transport.signed-sdp.v1.
    // The strict attempt rejects, but the active unsigned session stays open and usable.
    await expect(
      client.connect({
        peerId: SELLER_PEER_ID,
        providers: [],
        capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
      }),
    ).rejects.toThrow(/unsigned SDP/i);
    expect(harness.connectionCount()).toBe(2);
    expect(activeWiring.conn.isOpen).toBe(true);
    const reusedWiring = await client.requireSession(SELLER_PEER_ID);
    expect(reusedWiring).toBe(activeWiring);
    expect(harness.connectionCount()).toBe(2);

    // 3. When the seller actually verifies a signed SDP answer, the old session IS retired and peer is pinned.
    answerMode = 'signed';
    await client.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    const signedWiring = await client.requireSession(SELLER_PEER_ID);
    expect(signedWiring).not.toBe(activeWiring);
    expect(signedWiring.conn.authenticatedSdp).toBe(true);
    expect(activeWiring.conn.isOpen).toBe(false);

    // 4. Trusted strict policy (explicit client config) fails closed and closes any open unsigned session immediately.
    answerMode = 'unsigned';
    const strictOpts = { connectTimeoutMs: 2_000, requireSignedSdp: false };
    const strictClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: strictOpts,
      env: harness.env,
    });
    await strictClient.connect(SELLER_PEER_ID);
    const strictOldWiring = await strictClient.requireSession(SELLER_PEER_ID);
    expect(strictOldWiring.conn.isOpen).toBe(true);
    strictOpts.requireSignedSdp = true;
    await expect(strictClient.connect(SELLER_PEER_ID)).rejects.toThrow(/unsigned SDP/i);
    expect(strictOldWiring.conn.isOpen).toBe(false);

    legacySession.close();
    await strictClient.close();
    await client.close();
  });

  it('interoperates with a v1-hello seller that advertises transport.signed-sdp.v1 and signs its SDP answer', async () => {
    let helloAccepted = false;
    let signAnswer = true;
    const harness = createSignalingHarness(
      (_offer, sendFromRelay) => {
        if (!helloAccepted) return;
        if (signAnswer) {
          const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
          sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
        } else {
          sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP });
        }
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

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: true },
      env: harness.env,
    });

    const session = await client.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    const wiring = await client.requireSession(SELLER_PEER_ID, [CONNECTION_CAPABILITY_SIGNED_SDP_V1]);
    expect(wiring.conn.isOpen).toBe(true);
    expect(wiring.conn.authenticatedSdp).toBe(true);
    const sentHello = harness.sentMessages.find((m) => m.type === 'hello') as { auth: { v?: number } };
    expect(sentHello.auth.v).toBeUndefined();
    session.close();

    // Still enforces signed SDP on reconnect against the same v1-hello seller.
    helloAccepted = false;
    signAnswer = false;
    await expect(client.connect(SELLER_PEER_ID)).rejects.toThrow(/unsigned SDP/i);
    await client.close();
  });

  it('prepares and signs the SDP offer before opening the signaling WebSocket', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
    });
    const BaseRtc = harness.env.RTCPeerConnection;
    class CandidateBufferingRtc extends BaseRtc {
      override async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
        await super.setLocalDescription(desc);
        // Emit a local ICE candidate before SignalingSocket.connect runs to verify buffering.
        this.onicecandidate?.({
          candidate: { candidate: 'candidate:1 1 udp 2122260223 127.0.0.1 54321 typ host', sdpMid: '0' },
        } as RTCPeerConnectionIceEvent);
      }
    }

    let offerSignStarted = false;
    let releaseOfferSign!: () => void;
    const delayedOfferWallet = new Proxy(BUYER_WALLET, {
      get(target, prop, receiver) {
        if (prop === 'signMessage') {
          return async (message: string | Uint8Array) => {
            if (!offerSignStarted && typeof message === 'string' && message.startsWith('antseed-msg-v1:sdp|')) {
              offerSignStarted = true;
              await new Promise<void>((resolve) => {
                releaseOfferSign = resolve;
              });
            }
            return target.signMessage(message);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const connectPromise = SellerConnection.connect(
      `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
      delayedOfferWallet,
      {
        RTCPeerConnection: CandidateBufferingRtc as unknown as typeof RTCPeerConnection,
        WebSocket: harness.env.WebSocket,
      },
      { sellerPeerId: SELLER_PEER_ID, requireSignedSdp: true, connectTimeoutMs: 2_000 },
    );

    await waitForCondition(() => offerSignStarted);
    await new Promise((r) => setTimeout(r, 20));
    expect(harness.connectionCount()).toBe(0);
    expect(harness.sentMessages).toHaveLength(0);

    releaseOfferSign();
    const conn = await connectPromise;
    expect(harness.connectionCount()).toBe(1);
    expect(conn.isOpen).toBe(true);
    expect(conn.authenticatedSdp).toBe(true);
    expect(harness.sentMessages.map((m) => m.type)).toEqual(['hello', 'sdp', 'candidate']);
    expect(harness.sentMessages[2]).toEqual({
      type: 'candidate',
      candidate: 'candidate:1 1 udp 2122260223 127.0.0.1 54321 typ host',
      mid: '0',
    });
    conn.close();
  });

  it('bounds replacement bridge retries to transient capacity errors and cancels immediately on disconnect', async () => {
    // 1. Non-retryable 403 upgrade rejection fails immediately without retrying.
    let wsAttempts = 0;
    const fakeRtc = createSignalingHarness(() => {}).env.RTCPeerConnection;
    class FirstOpenThen403Ws implements WebSocketLike {
      binaryType = 'arraybuffer';
      readyState = 0;
      private listeners = new Map<string, ((event: any) => void)[]>();
      constructor() {
        const index = ++wsAttempts;
        queueMicrotask(() => {
          if (index === 1) {
            this.readyState = 1;
            for (const l of [...(this.listeners.get('open') ?? [])]) l({});
            return;
          }
          this.readyState = 3;
          for (const l of [...(this.listeners.get('error') ?? [])]) {
            l({ message: 'Unexpected server response: 403' });
          }
        });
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
      send(): void {}
      close(): void { this.readyState = 3; }
    }

    const client1 = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: { RTCPeerConnection: fakeRtc, WebSocket: FirstOpenThen403Ws },
    });
    const pending1 = client1.connect(SELLER_PEER_ID);
    await waitForCondition(() => wsAttempts === 1);
    const strict1 = client1.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    await expect(strict1).rejects.toThrow(/403/);
    await expect(pending1).rejects.toThrow(/403/);
    expect(wsAttempts).toBe(2);
    await client1.close();

    // 2. disconnect() during retry backoff cancels immediately.
    let ws2Attempts = 0;
    class FirstOpenThen429Ws implements WebSocketLike {
      binaryType = 'arraybuffer';
      readyState = 0;
      private listeners = new Map<string, ((event: any) => void)[]>();
      constructor() {
        const index = ++ws2Attempts;
        queueMicrotask(() => {
          if (index === 1) {
            this.readyState = 1;
            for (const l of [...(this.listeners.get('open') ?? [])]) l({});
            return;
          }
          this.readyState = 3;
          for (const l of [...(this.listeners.get('error') ?? [])]) {
            l({ message: 'Unexpected server response: 429' });
          }
        });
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
      send(): void {}
      close(): void { this.readyState = 3; }
    }

    const client2 = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 10_000, requireSignedSdp: false },
      env: { RTCPeerConnection: fakeRtc, WebSocket: FirstOpenThen429Ws },
    });
    const pending2 = client2.connect(SELLER_PEER_ID);
    await waitForCondition(() => ws2Attempts === 1);
    const strict2 = client2.connect({
      peerId: SELLER_PEER_ID,
      providers: [],
      capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
    });
    await waitForCondition(() => ws2Attempts === 2);
    const startCancel = Date.now();
    client2.disconnect(SELLER_PEER_ID);
    await expect(strict2).rejects.toThrow(/disconnected|aborted/i);
    await expect(pending2).rejects.toThrow(/disconnected|aborted|superseded/i);
    expect(Date.now() - startCancel).toBeLessThan(200);
    await client2.close();
  });
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
