import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import {
  CONNECTION_CAPABILITY_SIGNED_SDP_V1,
  buildConnectionAuthPayload,
  bytesToHex,
  signData,
  toPeerId,
  verifyAndDecodeMetadata,
  verifyUtf8,
  type PeerMetadata,
} from '@antseed/protocol';
import { encodeMetadataForSigning } from '@antseed/node/discovery';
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
const ANSWER_SDP = 'v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:BB:CC:DD:EE:FF\r\n';
const MITM_ANSWER_SDP = 'v=0\r\no=- 3 1 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 EE:EE:EE:EE:EE:EE\r\n';

interface RelayResponder {
  send: (msg: Record<string, unknown>) => void;
  sendBatch: (messages: Record<string, unknown>[]) => void;
  close: (code?: number, reason?: string) => void;
}

interface HarnessOptions {
  channelOpen?: 'microtask' | 'sync';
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
      onclose: (() => void) | null;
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
  it('sends v2 capability-bound hello and signed SDP offer verified by @antseed/node', async () => {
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

    const session = await client.connect(SELLER_PEER_ID);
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

  it('supports v1-only legacy sellers only when explicitly opted in and never falls back in secure mode', async () => {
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

    const legacyHarness = createV1OnlyHarness();
    const legacyClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000, requireSignedSdp: false },
      env: legacyHarness.env,
    });
    const session = await legacyClient.connect(SELLER_PEER_ID);
    expect(legacyHarness.connectionCount()).toBe(1);
    const legacyHello = legacyHarness.sentMessages.find((m) => m.type === 'hello') as { auth: { v?: number } };
    expect(legacyHello.auth.v).toBeUndefined();
    session.close();
    await legacyClient.close();

    // Default secure mode sends v2 hello, fails against a v1-only seller, and does NOT retry in legacy mode.
    const secureHarness = createV1OnlyHarness();
    const secureClient = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000 },
      env: secureHarness.env,
    });
    await expect(secureClient.connect(SELLER_PEER_ID)).rejects.toThrow(/v1-only seller rejected v2 hello/);
    expect(secureHarness.connectionCount()).toBe(1);
    await secureClient.close();

    // Even with requireSignedSdp: false, verified signed-sdp capability forbids legacy mode.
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

  it('preserves the three-argument SellerConnection.connect call using the bridge URL peerId', async () => {
    const signedHarness = createSignalingHarness((_offer, sendFromRelay) => {
      const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
    });

    const conn = await SellerConnection.connect(
      `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
      BUYER_WALLET,
      signedHarness.env,
    );
    expect(conn.isOpen).toBe(true);
    expect(conn.authenticatedSdp).toBe(true);
    conn.close();

    // Three-argument call still rejects unsigned answers for the URL's sellerPeerId.
    const unsignedHarness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP });
    });
    await expect(
      SellerConnection.connect(
        `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
        BUYER_WALLET,
        unsignedHarness.env,
      ),
    ).rejects.toThrow(/unsigned SDP/i);

    // Rejects mismatch when both options.sellerPeerId and bridge URL peerId are provided.
    await expect(
      SellerConnection.connect(
        `ws://relay.invalid/bridge/${SELLER_PEER_ID}`,
        BUYER_WALLET,
        signedHarness.env,
        { sellerPeerId: MITM_PEER_ID },
      ),
    ).rejects.toThrow(/does not match bridge URL/i);

    // Still rejects when neither options.sellerPeerId nor bridge URL supplies a peerId.
    await expect(
      SellerConnection.connect('ws://relay.invalid/ws', BUYER_WALLET, signedHarness.env),
    ).rejects.toThrow(/sellerPeerId is required/i);
  });

  it('rejects an unsigned SDP answer from a malicious relay', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP });
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000 },
      env: harness.env,
    });

    await expect(client.connect(SELLER_PEER_ID)).rejects.toThrow(/unsigned SDP/i);
    expect(harness.appliedRemoteDescriptions).toHaveLength(0);
    await client.close();
  });

  it('rejects an SDP answer signed by a MITM peer instead of the target seller', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      const auth = nodeBuildSdpAuthEnvelope(MITM_PEER_ID, MITM_WALLET, 'answer', MITM_ANSWER_SDP);
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP, auth });
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000 },
      env: harness.env,
    });

    await expect(client.connect(SELLER_PEER_ID)).rejects.toThrow(/SDP signature.*rejected/i);
    expect(harness.appliedRemoteDescriptions).toHaveLength(0);
    await client.close();
  });

  it('rejects a seller-signed SDP answer whose fingerprint was tampered with by the relay', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: MITM_ANSWER_SDP, auth });
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000 },
      env: harness.env,
    });

    await expect(client.connect(SELLER_PEER_ID)).rejects.toThrow(/SDP signature.*rejected/i);
    expect(harness.appliedRemoteDescriptions).toHaveLength(0);
    await client.close();
  });

  it('rejects a seller SDP answer with a timestamp outside the 30s skew window', async () => {
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      const staleTs = Date.now() - 60_000;
      const auth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP, staleTs);
      sendFromRelay({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth });
    });

    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: BUYER_WALLET,
      payment: { rpcUrl: '' },
      connection: { connectTimeoutMs: 2_000 },
      env: harness.env,
    });

    await expect(client.connect(SELLER_PEER_ID)).rejects.toThrow(/skew/i);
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
      connection: { connectTimeoutMs: 2_000 },
      env: harness.env,
    });

    const first = await client.connect(SELLER_PEER_ID);
    first.close();
    await expect(client.connect(SELLER_PEER_ID)).rejects.toThrow(/replayed/i);
    expect(harness.appliedRemoteDescriptions).toHaveLength(1);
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

    // Calling connect with signed-sdp capability must tear down the unsigned session and reject the unsigned seller.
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

  it('does not reuse an in-flight legacy handshake when a concurrent caller requires signed SDP', async () => {
    const pendingOffers: Array<{ send: (msg: Record<string, unknown>) => void }> = [];
    const harness = createSignalingHarness((_offer, sendFromRelay) => {
      pendingOffers.push({ send: sendFromRelay });
    });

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

    // Complete the older legacy handshake unsigned first, and the stricter one signed.
    pendingOffers[0]!.send({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP });
    const signedAuth = nodeBuildSdpAuthEnvelope(SELLER_PEER_ID, SELLER_WALLET, 'answer', ANSWER_SDP);
    pendingOffers[1]!.send({ type: 'sdp', descriptionType: 'answer', sdp: ANSWER_SDP, auth: signedAuth });

    const [legacySession, strictSession] = await Promise.all([legacyPromise, strictPromise]);
    expect(harness.connectionCount()).toBe(2);
    expect(strictSession.peer.peerId).toBe(SELLER_PEER_ID);
    expect(legacySession.peer.peerId).toBe(SELLER_PEER_ID);
    // Live session must be the signed one, not the superseded unsigned legacy connection.
    const liveWiring = await client.requireSession(SELLER_PEER_ID, [CONNECTION_CAPABILITY_SIGNED_SDP_V1]);
    expect(liveWiring.authenticatedSdp).toBe(true);
    expect(harness.connectionCount()).toBe(2);
    await client.close();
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

  it('verifies cross-locale announcements via relay rawMetadata wire bytes and rejects tampered raw bytes', async () => {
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

    // Browser runs English collation (a, ä, Z): neither en-US nor code-unit (Z, a, ä) matches Swedish.
    localeSpy.mockImplementation(function (this: string, other: string) {
      return englishCollator.compare(this, other);
    });
    expect(verifyAndDecodeMetadata(signedDoc)).toBeNull();

    const rawB64 = Buffer.from(rawWire).toString('base64');
    const tamperedRaw = new Uint8Array(rawWire);
    tamperedRaw[tamperedRaw.length - 70] ^= 0xff;
    const tamperedWallet = new Wallet('0x' + '77'.repeat(32));
    const tamperedPeerId = toPeerId(tamperedWallet.address.slice(2).toLowerCase());
    const tamperedDoc = { ...signedDoc, peerId: tamperedPeerId };

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      peers: [signedDoc, tamperedDoc],
      rawMetadata: {
        [SELLER_PEER_ID]: rawB64,
        [tamperedPeerId]: Buffer.from(tamperedRaw).toString('base64'),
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
    expect(sellers.map((s) => s.peerId)).toEqual([SELLER_PEER_ID]);
    expect(sellers[0]!.providerPricing?.openai?.services?.['ä']).toEqual({
      inputUsdPerMillion: 5,
      outputUsdPerMillion: 6,
    });
    await client.close();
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
      { sellerPeerId: SELLER_PEER_ID, connectTimeoutMs: 2_000 },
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
