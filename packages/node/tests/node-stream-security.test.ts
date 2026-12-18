import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { BuyerRequestHandler, type BuyerRequestHandlerConfig } from '../src/buyer-request-handler.js';
import { exposedResponseHeaders } from '../src/utils/response-headers.js';
import { createResponseAuthPayload } from '../src/verification/response-auth.js';
import { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } from '../src/types/protocol.js';
import {
  ANTSEED_STREAMING_RESPONSE_HEADER,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
  type SerializedHttpResponseChunk,
} from '../src/types/http.js';
import type { PeerInfo } from '../src/types/peer.js';

interface StreamingHarness {
  readonly mux: { cancelProxyRequest: ReturnType<typeof vi.fn> };
  waitUntilRegistered: () => Promise<void>;
  emitStreamingStart: () => void;
  emitChunk: (chunk: SerializedHttpResponseChunk) => void;
}

function createNoopVerificationMux(): { waitForResponseAuth: ReturnType<typeof vi.fn> } {
  return {
    waitForResponseAuth: vi.fn(() => Promise.reject(new Error('response auth unavailable in test'))),
  };
}

function createHandler(config: BuyerRequestHandlerConfig): { handler: BuyerRequestHandler; harness: StreamingHarness } {
  let onResponse: ((response: SerializedHttpResponse, metadata: { streamingStart: boolean }) => void) | null = null;
  let onChunk: ((chunk: SerializedHttpResponseChunk) => void) | null = null;
  let resolveRegistered: (() => void) | null = null;
  const registered = new Promise<void>((resolve) => {
    resolveRegistered = resolve;
  });

  const mux = {
    sendProxyRequest: vi.fn(
      (
        _request: SerializedHttpRequest,
        responseHandler: (response: SerializedHttpResponse, metadata: { streamingStart: boolean }) => void,
        chunkHandler: (chunk: SerializedHttpResponseChunk) => void,
      ) => {
        onResponse = responseHandler;
        onChunk = chunkHandler;
        resolveRegistered?.();
      },
    ),
    cancelProxyRequest: vi.fn(),
  };

  const handler = new BuyerRequestHandler(config, {
    localPeerId: 'a'.repeat(40),
    negotiator: null,
    verificationStorage: null,
    verificationSampler: null,
    getConnection: vi.fn(async () => ({ state: 'open' })) as any,
    getMux: vi.fn(() => mux) as any,
    getVerificationMux: vi.fn(() => createNoopVerificationMux()) as any,
    registerPaymentMux: vi.fn(),
  });

  const harness: StreamingHarness = {
    mux,
    waitUntilRegistered: () => registered,
    emitStreamingStart: () => {
      if (!onResponse) throw new Error('stream response handler is not registered');
      onResponse(
        {
          requestId: '',
          statusCode: 200,
          headers: {
            [ANTSEED_STREAMING_RESPONSE_HEADER]: '1',
            'content-type': 'text/event-stream',
          },
          body: new Uint8Array(0),
        },
        { streamingStart: true },
      );
    },
    emitChunk: (chunk) => {
      if (!onChunk) throw new Error('stream chunk handler is not registered');
      onChunk(chunk);
    },
  };

  return { handler, harness };
}

describe('BuyerRequestHandler streaming security guards', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('rejects streaming responses that exceed max buffered size', async () => {
    const requestId = 'stream-size-limit';
    const { handler, harness } = createHandler({
      maxStreamBufferBytes: 4,
      maxStreamDurationMs: 60_000,
    });
    const peer = { peerId: 'b'.repeat(40) } as PeerInfo;
    const request: SerializedHttpRequest = {
      requestId,
      method: 'POST',
      path: '/v1/messages',
      headers: { accept: 'text/event-stream' },
      body: new Uint8Array(0),
    };

    const promise = handler.sendRequest(peer, request);
    await harness.waitUntilRegistered();
    harness.emitStreamingStart();
    harness.emitChunk({
      requestId,
      data: new Uint8Array([1, 2, 3, 4, 5]),
      done: false,
    });

    await expect(promise).rejects.toThrow('exceeded max buffered size');
    expect(harness.mux.cancelProxyRequest).toHaveBeenCalledWith(requestId);
  });

  it('rejects streaming responses that exceed max stream duration', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const requestId = 'stream-duration-limit';
    const { handler, harness } = createHandler({
      maxStreamBufferBytes: 1024,
      maxStreamDurationMs: 100,
    });
    const peer = { peerId: 'b'.repeat(40) } as PeerInfo;
    const request: SerializedHttpRequest = {
      requestId,
      method: 'POST',
      path: '/v1/messages',
      headers: { accept: 'text/event-stream' },
      body: new Uint8Array(0),
    };

    const promise = handler.sendRequest(peer, request);
    await harness.waitUntilRegistered();
    harness.emitStreamingStart();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.200Z'));
    harness.emitChunk({
      requestId,
      data: new Uint8Array([1]),
      done: false,
    });

    await expect(promise).rejects.toThrow('exceeded max duration');
    expect(harness.mux.cancelProxyRequest).toHaveBeenCalledWith(requestId);
  });

  it('still reconstructs streamed responses under configured limits', async () => {
    const requestId = 'stream-success';
    const { handler, harness } = createHandler({
      maxStreamBufferBytes: 1024,
      maxStreamDurationMs: 60_000,
    });
    const peer = { peerId: 'b'.repeat(40) } as PeerInfo;
    const request: SerializedHttpRequest = {
      requestId,
      method: 'POST',
      path: '/v1/messages',
      headers: { accept: 'text/event-stream' },
      body: new Uint8Array(0),
    };

    const promise = handler.sendRequest(peer, request);
    await harness.waitUntilRegistered();
    harness.emitStreamingStart();
    harness.emitChunk({
      requestId,
      data: new Uint8Array([1, 2]),
      done: false,
    });
    harness.emitChunk({
      requestId,
      data: new Uint8Array([3]),
      done: true,
    });

    const response = await promise;
    expect([...response.body]).toEqual([1, 2, 3]);
  });

  // Cost trailer tests removed — cost data now flows through NeedAuth on PaymentMux.
  // Done chunks pass through to the client untouched.

  it('passes done chunk data through without modification', async () => {
    const requestId = 'stream-passthrough';
    const { handler, harness } = createHandler({
      maxStreamBufferBytes: 1024,
      maxStreamDurationMs: 60_000,
    });
    const peer = { peerId: 'b'.repeat(40) } as PeerInfo;
    const request: SerializedHttpRequest = {
      requestId,
      method: 'POST',
      path: '/v1/messages',
      headers: { accept: 'application/octet-stream' },
      body: new Uint8Array(0),
    };

    const payload = new Uint8Array([1, 0, 2, 3]);
    const chunks: Uint8Array[] = [];
    const promise = handler.sendRequest(peer, request, {
      onResponseStart: () => {},
      onResponseChunk: (chunk: SerializedHttpResponseChunk) => {
        if (chunk.data.length > 0) chunks.push(chunk.data);
      },
    });
    await harness.waitUntilRegistered();
    harness.emitStreamingStart();
    harness.emitChunk({
      requestId,
      data: payload,
      done: true,
    });

    const response = await promise;
    expect([...response.body]).toEqual([1, 0, 2, 3]);
    expect([...chunks[0]!]).toEqual([1, 0, 2, 3]);
  });

  it('does not enforce buffer limit in streaming callback mode', async () => {
    const requestId = 'stream-no-limit';
    const { handler, harness } = createHandler({
      maxStreamBufferBytes: 4,
      maxStreamDurationMs: 60_000,
    });
    const peer = { peerId: 'b'.repeat(40) } as PeerInfo;
    const request: SerializedHttpRequest = {
      requestId,
      method: 'POST',
      path: '/v1/messages',
      headers: { accept: 'text/event-stream' },
      body: new Uint8Array(0),
    };

    const chunks: Uint8Array[] = [];
    const promise = handler.sendRequest(peer, request, {
      onResponseStart: () => {},
      onResponseChunk: (chunk: SerializedHttpResponseChunk) => {
        if (chunk.data.length > 0) chunks.push(chunk.data);
      },
    });
    await harness.waitUntilRegistered();
    harness.emitStreamingStart();
    harness.emitChunk({
      requestId,
      data: new Uint8Array([1, 2, 3, 4, 5]),
      done: false,
    });
    harness.emitChunk({
      requestId,
      data: new Uint8Array([6, 7, 8, 9, 10]),
      done: true,
    });

    const response = await promise;
    expect(response.statusCode).toBe(200);
    expect(chunks.length).toBe(2);
  });

  it('completes a >cap SSE stream from a real receipted seller using exposedResponseHeaders with bounded RAM', async () => {
    const encoder = new TextEncoder();
    const sellerWallet = new Wallet(`0x${'55'.repeat(32)}`);
    const sellerPeerId = sellerWallet.address.slice(2).toLowerCase();
    const buyerPeerId = 'a'.repeat(40);
    const requestId = 'real-seller-sse-overflow';
    const request: SerializedHttpRequest = {
      requestId,
      method: 'POST',
      path: '/v1/messages',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: encoder.encode(JSON.stringify({ model: 'k3', messages: [] })),
    };
    const peer = {
      peerId: sellerPeerId,
      providers: ['anthropic'],
      providerPricing: { anthropic: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } },
      capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
    } as unknown as PeerInfo;

    const startEvent = encoder.encode(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 30, cache_read_input_tokens: 5_000, output_tokens: 1 } } })}\n\n`);
    const bodyChunk = encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'w'.repeat(400) } })}\n\n`);
    const endEvent = encoder.encode(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 90 } })}\n\n`);
    const fullBody = Buffer.concat([startEvent, bodyChunk, bodyChunk, endEvent]);

    // Real seller allowlist strips content-length from SSE responses.
    const sellerHeaders = exposedResponseHeaders({
      'content-type': 'text/event-stream',
      'content-length': String(fullBody.length),
      [ANTSEED_STREAMING_RESPONSE_HEADER]: '1',
    });
    expect(sellerHeaders['content-length']).toBeUndefined();

    const receipt = createResponseAuthPayload({
      request: { ...request, headers: { ...request.headers, 'x-antseed-provider': 'anthropic' } },
      response: { requestId, statusCode: 200, headers: sellerHeaders, body: fullBody },
      buyerPeerId,
      sellerPeerId,
      advertisedService: 'k3',
      provider: 'anthropic',
      responseStartedAt: 1,
      responseCompletedAt: 2,
    }, sellerWallet);

    let onResponse: ((response: SerializedHttpResponse, metadata: { streamingStart: boolean }) => void) | null = null;
    let onChunk: ((chunk: SerializedHttpResponseChunk) => void | Promise<void>) | null = null;
    let resolveRegistered: (() => void) | null = null;
    const registered = new Promise<void>((resolve) => { resolveRegistered = resolve; });
    const inserted: Array<{ verified: boolean; verificationError: string | null }> = [];

    const handler = new BuyerRequestHandler({ maxStreamBufferBytes: 256, maxStreamDurationMs: 60_000 }, {
      localPeerId: buyerPeerId,
      negotiator: null,
      verificationStorage: { insertResponseAuth: (record) => { inserted.push(record); } },
      verificationSampler: null,
      getConnection: vi.fn(async () => ({ state: 'open' })) as any,
      getMux: vi.fn(() => ({
        sendProxyRequest: (_req: SerializedHttpRequest, resCb: typeof onResponse, chunkCb: typeof onChunk) => {
          onResponse = resCb;
          onChunk = chunkCb;
          resolveRegistered?.();
        },
        cancelProxyRequest: vi.fn(),
      })) as any,
      getVerificationMux: vi.fn(() => ({ waitForResponseAuth: vi.fn(async () => receipt) })) as any,
      registerPaymentMux: vi.fn(),
    });

    const forwarded: Uint8Array[] = [];
    const pending = handler.sendRequest(peer, request, {
      onResponseStart: () => {},
      onResponseChunk: (chunk) => { if (chunk.data.length > 0) forwarded.push(chunk.data); },
    });
    await registered;

    onResponse!({ requestId, statusCode: 200, headers: sellerHeaders, body: new Uint8Array(0) }, { streamingStart: true });
    await onChunk!({ requestId, data: startEvent, done: false });
    await onChunk!({ requestId, data: bodyChunk, done: false });
    await onChunk!({ requestId, data: bodyChunk, done: false });
    await onChunk!({ requestId, data: endEvent, done: true });

    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(forwarded).toHaveLength(4);
    expect(response.body.length).toBe(256);
    expect(response.streamedUsage).toEqual({
      bodyTruncated: true,
      reportedUsage: { inputTokens: 5_030, freshInputTokens: 30, cachedInputTokens: 5_000, outputTokens: 90 },
      estimatedChatOutputTokens: null,
    });
    await vi.waitFor(() => expect(inserted).toHaveLength(1));
    expect(inserted[0]!.verified).toBe(false);
    expect(inserted[0]!.verificationError).toBe('response_body_truncated');
  });
});
