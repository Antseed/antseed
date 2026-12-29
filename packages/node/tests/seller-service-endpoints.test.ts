import { describe, expect, it, vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { decodeHttpResponse, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { MessageType } from '../src/types/protocol.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import type { ServiceApiProtocol } from '../src/types/service-api.js';
import { VerificationMux } from '../src/verification/index.js';

const encoder = new TextEncoder();
const BUYER = '22'.repeat(20);
const CHANNEL = '0x' + 'ab'.repeat(32);
const SERVICE = 'test-model';
const MODEL_BODY = encoder.encode(JSON.stringify({ model: SERVICE, messages: [{ role: 'user', content: 'hi' }] }));

/** A provider that answers every request with a usage report, as an upstream would. */
function provider(name: string, protocols?: ServiceApiProtocol[]): Provider {
  return {
    name,
    services: [SERVICE],
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    ...(protocols ? { serviceApiProtocols: { [SERVICE]: protocols } } : {}),
    maxConcurrency: 1,
    handleRequest: vi.fn(async (request: SerializedHttpRequest) => ({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })),
    })),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

/** Serves one request on a paid channel and returns the answer and what was charged. */
async function serve(target: Provider, method: string, path: string, body: Uint8Array = MODEL_BODY) {
  let spent = 0n;
  const manager = {
    hasSession: () => true,
    hasClosingChannel: () => false,
    getChannelByPeer: () => ({ sessionId: CHANNEL, authMax: '0' }),
    waitForPendingAuths: async () => {},
    getAcceptedCumulative: () => spent,
    getCumulativeSpend: () => spent,
    getEffectiveReserveMax: () => 1_000_000_000n,
    getReserveMax: () => 1_000_000_000n,
    isChannelBlocked: () => false,
    beginBillableRequest: () => {},
    endBillableRequest: () => {},
    recordSpend: (_channel: string, amount: bigint) => { spent += amount; },
  };
  const handler = new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
    providers: [target],
    sellerPaymentManager: manager as any,
    sessionTracker: null,
    channelsClient: {} as any,
    announcer: null,
    emit: () => false,
  });
  const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false) };
  const { mux } = handler.handleConnection(conn as any, BUYER, { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any, new VerificationMux(conn as any));
  await mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest({ requestId: 'req-1', method, path, headers: { 'content-type': 'application/json' }, body }),
  });
  const frame = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message).find((message) => message.type === MessageType.HttpResponse)!;
  const response = decodeHttpResponse(frame.payload);
  const code = response.statusCode >= 400 ? JSON.parse(new TextDecoder().decode(response.body)).error?.code : undefined;
  return { status: response.statusCode, code, spent };
}

describe('seller forwards only the endpoints of the service protocol', () => {
  it.each<[string, ServiceApiProtocol[] | undefined, string, string]>([
    ['a file upload', ['openai-chat-completions'], 'POST', '/v1/files'],
    ['a fine-tuning job', ['openai-chat-completions'], 'POST', '/v1/fine_tuning/jobs'],
    ['a batch', ['openai-chat-completions'], 'POST', '/v1/batches'],
    ['a file deletion', ['openai-chat-completions'], 'DELETE', '/v1/files/file-1'],
    ['a list of stored completions', ['openai-chat-completions'], 'GET', '/v1/chat/completions'],
    ['a stored completion', ['openai-chat-completions'], 'POST', '/v1/chat/completions/chatcmpl-1'],
    ['an embedding', ['openai-chat-completions'], 'POST', '/v1/embeddings'],
    ['a message batch', ['anthropic-messages'], 'POST', '/v1/messages/batches'],
    ['a stored response', ['openai-responses'], 'GET', '/v1/responses/resp_1'],
    ['a response cancel', ['openai-responses'], 'POST', '/v1/responses/resp_1/cancel'],
    ['a stored response deletion', ['openai-responses'], 'DELETE', '/v1/responses/resp_1'],
    ['the input items of a stored response', ['openai-responses'], 'GET', '/v1/responses/resp_1/input_items'],
    ['a retired legacy text completion', ['anthropic-messages'], 'POST', '/v1/complete'],
    ['an image variation', ['openai-images'], 'POST', '/v1/images/variations'],
    ['a transcription', ['openai-audio-speech'], 'POST', '/v1/audio/transcriptions'],
    ['a file upload to a service that names no protocol', undefined, 'POST', '/v1/files'],
    ['an image request to an anthropic provider that names no protocol', undefined, 'POST', '/v1/images/generations'],
  ])('refuses %s without calling the provider or charging', async (_name, protocols, method, path) => {
    const target = provider(protocols === undefined && path === '/v1/images/generations' ? 'anthropic' : 'p', protocols);
    // A speech service prices its request before anything else, so it gets a request it can price.
    const body = protocols?.includes('openai-audio-speech') ? encoder.encode(JSON.stringify({ model: SERVICE, input: 'hi', voice: 'alloy' })) : MODEL_BODY;
    const { status, code, spent } = await serve(target, method, path, body);
    expect(status).toBe(404);
    expect(code).toBe('endpoint_not_served');
    expect(target.handleRequest).not.toHaveBeenCalled();
    expect(spent).toBe(0n);
  });

  it.each<[string, ServiceApiProtocol[] | undefined, string]>([
    ['a chat completion', ['openai-chat-completions'], '/v1/chat/completions'],
    ['a chat completion with a query', ['openai-chat-completions'], '/v1/chat/completions?client=1'],
    ['a message', ['anthropic-messages'], '/v1/messages?beta=true'],
    ['a response', ['openai-responses'], '/v1/responses'],
    ['a response compaction', ['openai-responses'], '/v1/responses/compact'],
    ['a completion', ['openai-completions'], '/v1/completions'],
    ['an image generation', ['openai-images'], '/v1/images/generations'],
    ['a chat completion on a service of two protocols', ['openai-images', 'openai-chat-completions'], '/v1/chat/completions'],
    ['a message the buyer can translate to the service protocol', ['openai-chat-completions'], '/v1/messages'],
    ['a chat completion to a service that names no protocol', undefined, '/v1/chat/completions'],
    ['a message to a service that names no protocol', undefined, '/v1/messages'],
  ])('serves %s', async (_name, protocols, path) => {
    const target = provider('p', protocols);
    const { status } = await serve(target, 'POST', path);
    expect(status).toBe(200);
    expect(target.handleRequest).toHaveBeenCalledTimes(1);
  });

  it('charges a response compaction by the usage it reports', async () => {
    const target = provider('p', ['openai-responses']);
    vi.mocked(target.handleRequest).mockImplementation(async (request) => ({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ id: 'x', object: 'response.compaction', output: [], usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 } })),
    }));
    const { status, spent } = await serve(target, 'POST', '/v1/responses/compact');
    expect(status).toBe(200);
    expect(spent).toBe(1200n);
  });

  // No estimate reads a compaction (its output is an encrypted item), so one without usage is never served free.
  it.each([
    ['as JSON', 'application/json', JSON.stringify({ id: 'x', object: 'response.compaction', output: [{ type: 'compaction', encrypted_content: 'abc' }] })],
    ['as a stream', 'text/event-stream', 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"x","output":[]}}\n\n'],
  ])('refuses a response compaction answered %s without usage, delivering nothing and charging nothing', async (_shape, contentType, answer) => {
    const target = provider('p', ['openai-responses']);
    const reply = (request: SerializedHttpRequest) => ({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': contentType }, body: encoder.encode(answer) });
    vi.mocked(target.handleRequest).mockImplementation(async (request) => reply(request));
    target.handleRequestStream = vi.fn(async (request, callbacks) => {
      const response = reply(request);
      callbacks.onResponseStart({ ...response, body: new Uint8Array(0) });
      await callbacks.onResponseChunk({ requestId: request.requestId, data: response.body, done: false });
      await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
      return response;
    });
    const { status, code, spent } = await serve(target, 'POST', '/v1/responses/compact');
    expect(status).toBe(502);
    expect(code).toBe('usage_missing');
    expect(spent).toBe(0n);
  });
});
