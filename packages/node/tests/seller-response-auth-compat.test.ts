import { describe, expect, it, vi } from 'vitest';
import { AntAgentProvider } from '../../ant-agent/src/provider.js';
import { BuyerRequestHandler } from '../src/buyer-request-handler.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import {
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  MessageType,
} from '../src/types/protocol.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import type { PeerId, PeerInfo } from '../src/types/peer.js';
import { ANTSEED_STREAMING_RESPONSE_HEADER, type SerializedHttpRequest } from '../src/types/http.js';
import { VerificationMux } from '../src/verification/index.js';
import { decodeResponseAuth } from '../src/verification/codec.js';
import { hashRequest } from '../src/verification/response-auth.js';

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

function makeHandler(provider = makeProvider()): SellerRequestHandler {
  return new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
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
}, request = REQUEST): Promise<number[]> {
  const handler = makeHandler();
  const paymentMux = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any;
  const verificationMux = new VerificationMux(conn as any);
  const { mux } = handler.handleConnection(conn as any, '22'.repeat(20), paymentMux, verificationMux);

  await mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest(request),
  });

  return conn.send.mock.calls.map(([frame]) => decodeFrame(frame)!.message.type);
}

describe('Seller response auth compatibility', () => {
  it('does not send response auth to peers without the response-auth capability', async () => {
    const conn = {
      send: vi.fn(),
      hasRemoteCapability: vi.fn(() => false),
    };

    const frameTypes = await serveRequest(conn);

    expect(frameTypes).toContain(MessageType.HttpResponse);
    expect(frameTypes).not.toContain(MessageType.VerificationResponseAuth);
  });

  it('sends response auth to peers that advertise the response-auth capability', async () => {
    const conn = {
      send: vi.fn(),
      hasRemoteCapability: vi.fn((capability: string) => capability === CONNECTION_CAPABILITY_RESPONSE_AUTH_V1),
    };

    const frameTypes = await serveRequest(conn);

    expect(frameTypes).toContain(MessageType.HttpResponse);
    expect(frameTypes).toContain(MessageType.VerificationResponseAuth);
  });

  it('signs the request as the buyer sent it, including a free-tier delegation header', async () => {
    const conn = {
      send: vi.fn(),
      hasRemoteCapability: vi.fn((capability: string) => capability === CONNECTION_CAPABILITY_RESPONSE_AUTH_V1),
    };
    const request = { ...REQUEST, headers: { ...REQUEST.headers, 'x-antseed-free-tier-delegations': 'delegations' } };

    await serveRequest(conn, request);

    const authFrame = conn.send.mock.calls
      .map(([frame]) => decodeFrame(frame)!.message)
      .find((message) => message.type === MessageType.VerificationResponseAuth)!;
    expect(decodeResponseAuth(authFrame.payload).requestHash).toBe(hashRequest(request));
  });

  it('signs the body as the buyer sent it, not the body the seller wrote for its provider', async () => {
    const conn = {
      send: vi.fn(),
      hasRemoteCapability: vi.fn((capability: string) => capability === CONNECTION_CAPABILITY_RESPONSE_AUTH_V1),
    };
    const request = { ...REQUEST, headers: { 'content-type': 'text/plain' }, body: new TextEncoder().encode(' { "model" : "test-model", "model": "test-model" } ') };

    await serveRequest(conn, { ...request, headers: { ...request.headers } });

    const authFrame = conn.send.mock.calls
      .map(([frame]) => decodeFrame(frame)!.message)
      .find((message) => message.type === MessageType.VerificationResponseAuth)!;
    expect(decodeResponseAuth(authFrame.payload).requestHash).toBe(hashRequest(request));
  });
});

/** One streamed request from a buyer to a seller of `provider`, over a connection that carries every frame: what the client got, and the buyer's record of the receipt. */
async function streamOverConnection(provider: Provider, statusCode = 200) {
  const seller = identityFromPrivateKeyHex('11'.repeat(32));
  const buyer = identityFromPrivateKeyHex('22'.repeat(32));
  const conn = (deliver: (raw: Uint8Array) => void) => ({ state: 'open', send: vi.fn(deliver), hasRemoteCapability: () => true, on: vi.fn(), off: vi.fn() }) as any;
  const receive = (mux: () => ProxyMux, verification: () => VerificationMux) => (raw: Uint8Array): void => {
    const { message } = decodeFrame(raw)!;
    if (message.type === MessageType.VerificationResponseAuth) void verification().handleFrame(message);
    else void mux().handleFrame(message);
  };
  const buyerConn = conn(receive(() => sellerMux, () => sellerVerification));
  const sellerConn = conn(receive(() => buyerMux, () => buyerVerification));
  const [buyerMux, buyerVerification, sellerVerification] = [new ProxyMux(buyerConn), new VerificationMux(buyerConn), new VerificationMux(sellerConn)];
  const { mux: sellerMux } = makeHandler(provider).handleConnection(sellerConn, buyer.peerId, { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any, sellerVerification);
  const insertResponseAuth = vi.fn();
  const handler = new BuyerRequestHandler({ responseAuthTimeoutMs: 200 }, {
    localPeerId: buyer.peerId as PeerId,
    negotiator: null,
    verificationStorage: { insertResponseAuth },
    verificationSampler: null,
    getConnection: async () => buyerConn,
    getMux: () => buyerMux,
    getVerificationMux: () => buyerVerification,
    registerPaymentMux: vi.fn(),
  });
  const received: Uint8Array[] = [];
  const response = await handler.sendRequest(
    { peerId: seller.peerId, capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1] } as PeerInfo,
    { ...REQUEST, body: new TextEncoder().encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'help' }] })) },
    { onResponseStart: (start) => { received.push(start.body); }, onResponseChunk: (chunk) => { received.push(chunk.data); } },
  );
  expect(response.statusCode).toBe(statusCode);
  return { text: Buffer.concat(received).toString(), insertResponseAuth };
}

describe('receipt of a stream the provider cut short', () => {
  const STREAM_HEADERS = { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' };
  const event = (name: string, data: object): string => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
  const messageStart = event('message_start', { message: { id: 'msg', role: 'assistant', content: [], usage: { input_tokens: 1, output_tokens: 1 } } });
  /** Streams `chunks` after an opening frame with `opening`, then fails. */
  const cutProvider = (chunks: string[], opening = '', statusCode = 200): Provider => ({
    ...makeProvider(),
    handleRequestStream: async ({ requestId }: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
      callbacks.onResponseStart({ requestId, statusCode, headers: STREAM_HEADERS, body: Buffer.from(opening) });
      for (const chunk of chunks) callbacks.onResponseChunk({ requestId, data: Buffer.from(chunk), done: false });
      throw new Error('upstream reset');
    },
  });

  it('verifies for an agent whose follow-up call is answered without a stream', async () => {
    const toolTurn = [
      messageStart,
      event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'antseed_load_knowledge', input: {} } }),
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"name":"playbook"}' } }),
      event('content_block_stop', { index: 0 }),
      event('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } }),
      event('message_stop', {}),
    ];
    let calls = 0;
    const agent = new AntAgentProvider({
      ...makeProvider(),
      handleRequestStream: async ({ requestId }: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
        calls += 1;
        if (calls > 1) return { requestId, statusCode: 429, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":"busy"}') };
        const start = { requestId, statusCode: 200, headers: STREAM_HEADERS, body: new Uint8Array(0) };
        callbacks.onResponseStart(start);
        for (const chunk of toolTurn) callbacks.onResponseChunk({ requestId, data: Buffer.from(chunk), done: false });
        callbacks.onResponseChunk({ requestId, data: new Uint8Array(0), done: true });
        return { ...start, body: Buffer.from(toolTurn.join('')) };
      },
    }, { name: 'advisor', persona: 'You are an advisor.', guardrails: [], knowledge: [{ name: 'playbook', description: 'The playbook', content: 'steps' }] });

    const { text, insertResponseAuth } = await streamOverConnection(agent);
    expect(calls).toBe(2);
    expect(text).toMatch(/^event: message_start\n.*\n\nevent: error\n/);
    await vi.waitFor(() => expect(insertResponseAuth).toHaveBeenCalledOnce());
    expect(insertResponseAuth.mock.calls[0]![0]).toMatchObject({ verified: true, verificationError: null });
  });

  it.each([
    ['cut mid-event', ['data: {"a":1}\n\n', 'data: {"b'], '', 200],
    ['with some of it in the opening frame', ['data: {"a":1}\n\n'], messageStart, 200],
    ['that failed before it sent anything', [], '', 200],
    ['with an error status', ['data: {"a":1}\n\n'], messageStart, 500],
  ] as Array<[string, string[], string, number]>)('verifies for a stream %s', async (_name, chunks, opening, statusCode) => {
    const { insertResponseAuth } = await streamOverConnection(cutProvider(chunks, opening, statusCode), statusCode);
    await vi.waitFor(() => expect(insertResponseAuth).toHaveBeenCalledOnce());
    expect(insertResponseAuth.mock.calls[0]![0]).toMatchObject({ verified: true, verificationError: null });
  });

  it.each(['opening frame', 'chunk'])('verifies for a stream passed on as it is whose provider reuses the buffer of its %s', async (reused) => {
    const buffer = Buffer.from('one');
    const { text, insertResponseAuth } = await streamOverConnection({
      ...makeProvider(),
      handleRequestStream: async ({ requestId }: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
        const opening = reused === 'opening frame';
        callbacks.onResponseStart({ requestId, statusCode: 200, headers: { ...STREAM_HEADERS, 'content-type': 'text/plain' }, body: opening ? buffer : new Uint8Array(0) });
        if (!opening) await callbacks.onResponseChunk({ requestId, data: buffer, done: false });
        buffer.fill('x');
        throw new Error('upstream reset');
      },
    });
    expect(text.startsWith('one')).toBe(true);
    await vi.waitFor(() => expect(insertResponseAuth).toHaveBeenCalledOnce());
    expect(insertResponseAuth.mock.calls[0]![0]).toMatchObject({ verified: true, verificationError: null });
  });

  it('verifies for a stream of many small pieces whose provider reuses one buffer for all of them', async () => {
    const pieces = 20_000;
    const buffer = Buffer.alloc(7);
    const { text, insertResponseAuth } = await streamOverConnection({
      ...makeProvider(),
      handleRequestStream: async ({ requestId }: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
        callbacks.onResponseStart({ requestId, statusCode: 200, headers: { ...STREAM_HEADERS, 'content-type': 'text/plain' }, body: new Uint8Array(0) });
        for (let i = 0; i < pieces; i += 1) {
          buffer.write(`${String(i).padStart(6, '0')} `);
          await callbacks.onResponseChunk({ requestId, data: buffer, done: false });
        }
        throw new Error('upstream reset');
      },
    });
    expect(text.startsWith(Array.from({ length: pieces }, (_, i) => `${String(i).padStart(6, '0')} `).join(''))).toBe(true);
    await vi.waitFor(() => expect(insertResponseAuth).toHaveBeenCalledOnce());
    expect(insertResponseAuth.mock.calls[0]![0]).toMatchObject({ verified: true, verificationError: null });
  });

  it('leaves out the receipt of a stream longer than the seller keeps, instead of signing a part of it', async () => {
    const { text, insertResponseAuth } = await streamOverConnection(cutProvider(Array.from({ length: 5 }, () => `: ${'x'.repeat(4 * 1024 * 1024)}\n\n`)));
    expect(text).toContain('event: error');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(insertResponseAuth).not.toHaveBeenCalled();
  });
});
