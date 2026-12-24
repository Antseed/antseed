import { describe, expect, it, vi } from 'vitest';
import { BuyerRequestHandler } from '../src/buyer-request-handler.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import {
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  MessageType,
  type FramedMessage,
} from '../src/types/protocol.js';
import { ANTSEED_STREAMING_RESPONSE_HEADER, type SerializedHttpResponse } from '../src/types/http.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import type { PeerId, PeerInfo } from '../src/types/peer.js';
import { VerificationMux } from '../src/verification/index.js';
import { decodeResponseAuth } from '../src/verification/codec.js';
import { hashRequest, hashResponse } from '../src/verification/response-auth.js';

function makeProvider(): Provider {
  return {
    name: 'test-provider',
    services: ['test-model'],
    pricing: {
      defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
    },
    maxConcurrency: 1,
    async handleRequest(req) {
      return {
        requestId: req.requestId,
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ ok: true })),
      };
    },
    getCapacity() {
      return { current: 0, max: 1 };
    },
  };
}

const SELLER = identityFromPrivateKeyHex('11'.repeat(32));
const BUYER_PEER_ID = '22'.repeat(20) as PeerId;

function makeHandler(provider: Provider): SellerRequestHandler {
  return new SellerRequestHandler({
    identity: SELLER,
    providers: [provider],
    sellerPaymentManager: null,
    sessionTracker: null,
    channelsClient: null,
    announcer: null,
    emit: () => false,
  });
}

const REQUEST = {
  requestId: 'req-response-auth-compat',
  method: 'POST',
  path: '/v1/messages',
  headers: { 'content-type': 'application/json' } as Record<string, string>,
  body: new TextEncoder().encode(JSON.stringify({ model: 'test-model' })),
};

async function serveRequest(conn: {
  send: ReturnType<typeof vi.fn>;
  hasRemoteCapability: (capability: string) => boolean;
}, request = REQUEST, provider = makeProvider()): Promise<FramedMessage[]> {
  const handler = makeHandler(provider);
  const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
  const verificationMux = new VerificationMux(conn as any);
  const { mux } = handler.handleConnection(conn as any, BUYER_PEER_ID, paymentMux, verificationMux);

  await mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest(request),
  });

  return conn.send.mock.calls.map(([frame]) => decodeFrame(frame)!.message);
}

function readResponseAuth(messages: FramedMessage[]) {
  return decodeResponseAuth(messages.find(({ type }) => type === MessageType.VerificationResponseAuth)!.payload);
}

/** The response that a buyer puts together from the frames of a seller. */
async function assembleResponse(messages: FramedMessage[]): Promise<SerializedHttpResponse> {
  const buyer = new ProxyMux({ send: vi.fn() } as any);
  let response: SerializedHttpResponse | undefined;
  let isDone = false;
  buyer.sendProxyRequest(REQUEST, (start, { streamingStart }) => {
    response = start;
    isDone = !streamingStart;
  }, ({ data, done }) => {
    response = { ...response!, body: Buffer.concat([response!.body, data]) };
    isDone = done;
  });
  for (const message of messages) {
    if (message.type !== MessageType.VerificationResponseAuth) await buyer.handleFrame(message);
  }
  expect(isDone).toBe(true);
  return response!;
}

/** What a buyer stores about the receipt after it got the frames of a seller. */
async function checkReceiptAsBuyer(messages: FramedMessage[]) {
  const mux = new ProxyMux({
    send: (frame: Uint8Array) => {
      if (decodeFrame(frame)!.message.type !== MessageType.HttpRequest) return;
      queueMicrotask(async () => {
        for (const message of messages) {
          if (message.type !== MessageType.VerificationResponseAuth) await mux.handleFrame(message);
        }
      });
    },
  } as any);
  const insertResponseAuth = vi.fn();
  const buyer = new BuyerRequestHandler({}, {
    localPeerId: BUYER_PEER_ID,
    negotiator: null,
    verificationStorage: { insertResponseAuth },
    verificationSampler: null,
    getConnection: async () => ({ state: 'open' }),
    getMux: () => mux,
    getVerificationMux: () => ({ waitForResponseAuth: async () => readResponseAuth(messages) }),
    registerPaymentMux: vi.fn(),
  } as any);

  await buyer.sendRequest(
    { peerId: SELLER.peerId, capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1] } as PeerInfo,
    REQUEST,
    { onResponseStart: vi.fn(), onResponseChunk: vi.fn() },
  );
  await vi.waitFor(() => expect(insertResponseAuth).toHaveBeenCalledOnce());
  return insertResponseAuth.mock.calls[0]![0];
}

describe('Seller response auth compatibility', () => {
  it('does not send response auth to peers without the response-auth capability', async () => {
    const conn = {
      send: vi.fn(),
      hasRemoteCapability: vi.fn(() => false),
    };

    const frameTypes = (await serveRequest(conn)).map(({ type }) => type);

    expect(frameTypes).toContain(MessageType.HttpResponse);
    expect(frameTypes).not.toContain(MessageType.VerificationResponseAuth);
  });

  it('sends response auth to peers that advertise the response-auth capability', async () => {
    const conn = {
      send: vi.fn(),
      hasRemoteCapability: vi.fn((capability: string) => capability === CONNECTION_CAPABILITY_RESPONSE_AUTH_V1),
    };

    const frameTypes = (await serveRequest(conn)).map(({ type }) => type);

    expect(frameTypes).toContain(MessageType.HttpResponse);
    expect(frameTypes).toContain(MessageType.VerificationResponseAuth);
  });

  it('signs the request as the buyer sent it, including a free-tier delegation header', async () => {
    const conn = {
      send: vi.fn(),
      hasRemoteCapability: vi.fn((capability: string) => capability === CONNECTION_CAPABILITY_RESPONSE_AUTH_V1),
    };
    const request = { ...REQUEST, headers: { ...REQUEST.headers, 'x-antseed-free-tier-delegations': 'delegations' } };

    const messages = await serveRequest(conn, request);

    expect(readResponseAuth(messages).requestHash).toBe(hashRequest(request));
  });

  it('signs the body as the buyer sent it, not the body the seller wrote for its provider', async () => {
    const conn = {
      send: vi.fn(),
      hasRemoteCapability: vi.fn((capability: string) => capability === CONNECTION_CAPABILITY_RESPONSE_AUTH_V1),
    };
    const request = { ...REQUEST, headers: { 'content-type': 'text/plain' }, body: new TextEncoder().encode(' { "model" : "test-model", "model": "test-model" } ') };

    const messages = await serveRequest(conn, { ...request, headers: { ...request.headers } });

    expect(readResponseAuth(messages).requestHash).toBe(hashRequest(request));
  });

  it('signs the status and headers that opened the stream when the provider returns others', async () => {
    const conn = {
      send: vi.fn(),
      hasRemoteCapability: vi.fn((capability: string) => capability === CONNECTION_CAPABILITY_RESPONSE_AUTH_V1),
    };
    const headers = { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' };
    const start = { requestId: REQUEST.requestId, statusCode: 200, headers, body: new Uint8Array(0) };
    const body = new TextEncoder().encode('event: ping\ndata: {"type":"ping"}\n\n');
    const provider: Provider = {
      ...makeProvider(),
      async handleRequestStream({ requestId }, callbacks) {
        callbacks.onResponseStart(start);
        callbacks.onResponseChunk({ requestId, data: body, done: false });
        callbacks.onResponseChunk({ requestId, data: new Uint8Array(0), done: true });
        return { requestId, statusCode: 201, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{}') };
      },
    };

    const messages = await serveRequest(conn, REQUEST, provider);

    const received = await assembleResponse(messages);
    expect(received).toMatchObject({ statusCode: 200, headers: { 'content-type': 'text/event-stream' } });
    expect(new TextDecoder().decode(received.body)).toBe(new TextDecoder().decode(body));
    expect(readResponseAuth(messages).responseHash).toBe(hashResponse(received));
  });

  it.each([
    { statusCode: 200, end: 'breaks off' },
    { statusCode: 503, end: 'breaks off' },
    { statusCode: 200, end: 'ends' },
    { statusCode: 503, end: 'ends' },
  ])('signs what the buyer checks of a stream that opens with $statusCode and $end', async ({ statusCode, end }) => {
    const conn = {
      send: vi.fn(),
      hasRemoteCapability: vi.fn((capability: string) => capability === CONNECTION_CAPABILITY_RESPONSE_AUTH_V1),
    };
    const headers = { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' };
    const provider: Provider = {
      ...makeProvider(),
      async handleRequestStream({ requestId }, callbacks) {
        callbacks.onResponseStart({ requestId, statusCode, headers, body: new TextEncoder().encode(': open\n\n') });
        callbacks.onResponseChunk({ requestId, data: new TextEncoder().encode('event: ping\ndata: {"type":"ping"}\n\n'), done: false });
        if (end === 'breaks off') throw new Error('connection reset');
        callbacks.onResponseChunk({ requestId, data: new TextEncoder().encode('event: error\ndata: {"type":"error"}\n\n'), done: true });
        return { requestId, statusCode, headers, body: new Uint8Array(0) };
      },
    };

    const messages = await serveRequest(conn, REQUEST, provider);

    const received = await assembleResponse(messages);
    const text = new TextDecoder().decode(received.body);
    expect(text).toMatch(/^: open\n\nevent: ping\n.*\n\nevent: error\n/);
    expect(await checkReceiptAsBuyer(messages)).toMatchObject({ verified: true, verificationError: null });
  });
});
