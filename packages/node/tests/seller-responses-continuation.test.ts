import { describe, expect, it, vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { decodeHttpResponse, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { MessageType } from '../src/types/protocol.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import { VerificationMux } from '../src/verification/index.js';

function makeResponsesProvider(label: string, responseId: string, streamed = false): { provider: Provider; calls: string[] } {
  const calls: string[] = [];
  const provider: Provider = {
    name: 'openai',
    services: ['gpt-5'],
    serviceApiProtocols: { 'gpt-5': ['openai-responses'] },
    pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
    maxConcurrency: 4,
    handleRequest: vi.fn(async (req) => {
      calls.push(req.requestId);
      return {
        requestId: req.requestId,
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          id: responseId,
          object: 'response',
          model: 'gpt-5',
          status: 'completed',
          error: null,
          output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: label }] }],
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        })),
      };
    }),
    ...(streamed ? {
      handleRequestStream: vi.fn(async (req, callbacks) => {
        calls.push(req.requestId);
        const sse = [
          `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: responseId, object: 'response', status: 'in_progress' } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: responseId, object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: label }] }], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } })}\n\n`,
        ].join('');
        const bytes = new TextEncoder().encode(sse);
        callbacks.onResponseStart({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: new Uint8Array(0),
        });
        callbacks.onResponseChunk({ requestId: req.requestId, data: bytes, done: true });
        return {
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: bytes,
        };
      }),
    } : {}),
    getCapacity: () => ({ current: 0, max: 4 }),
  };
  return { provider, calls };
}

async function sendResponsesTurn(
  handler: SellerRequestHandler,
  buyerPeerId: string,
  requestId: string,
  body: Record<string, unknown>,
) {
  const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false) };
  const { mux } = handler.handleConnection(
    conn as any,
    buyerPeerId,
    { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any,
    new VerificationMux(conn as any),
  );
  await mux.handleFrame({
    type: MessageType.HttpRequest,
    messageId: 1,
    payload: encodeHttpRequest({
      requestId,
      method: 'POST',
      path: '/v1/responses',
      headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
      body: new TextEncoder().encode(JSON.stringify(body)),
    }),
  });
  const messages = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message);
  const frame = messages.find((message) => message.type === MessageType.HttpResponse)!;
  return decodeHttpResponse(frame.payload);
}

describe('seller stored Responses upstream-account binding', () => {
  const failing = { status: 'failing' as const, reason: 'timeout' as const, consecutiveFailures: 3, failingSince: 1_700_000_000_000 };

  it('keeps stored continuations on the issuing upstream account and fails closed when it becomes unhealthy', async () => {
    const acct1 = makeResponsesProvider('account-1', 'resp_acct1_buffered', false);
    const acct2 = makeResponsesProvider('account-2', 'resp_acct2_streamed', true);
    const handler = new SellerRequestHandler({
      identity: identityFromPrivateKeyHex('11'.repeat(32)),
      providers: [acct1.provider, acct2.provider],
      sellerPaymentManager: null,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      emit: () => false,
    });
    const buyerA = '22'.repeat(20);
    const buyerB = '33'.repeat(20);

    // Turn 1 (buffered): goes to healthy acct1 and binds resp_acct1_buffered -> acct1 for buyerA.
    const r1 = await sendResponsesTurn(handler, buyerA, 'req-1', { model: 'gpt-5', input: 'start' });
    expect(r1.statusCode).toBe(200);
    expect(acct1.calls).toEqual(['req-1']);
    expect(acct2.calls).toEqual([]);

    // acct1 becomes unhealthy while acct2 is healthy.
    acct1.provider.serviceHealth = { 'gpt-5': failing };

    // Turn 2: continuing resp_acct1_buffered MUST fail closed (503 continuation_route_unavailable) rather than hitting acct2.
    const r2 = await sendResponsesTurn(handler, buyerA, 'req-2', {
      model: 'gpt-5',
      previous_response_id: 'resp_acct1_buffered',
      input: 'follow up',
    });
    expect(r2.statusCode).toBe(503);
    expect(JSON.parse(new TextDecoder().decode(r2.body)).error).toMatchObject({
      code: 'continuation_route_unavailable',
    });
    expect(acct2.calls).toEqual([]);

    // Another buyer does NOT inherit buyerA's binding and routes normally to healthy acct2.
    const rOtherBuyer = await sendResponsesTurn(handler, buyerB, 'req-other', {
      model: 'gpt-5',
      previous_response_id: 'resp_acct1_buffered',
      input: 'independent buyer',
    });
    expect(rOtherBuyer.statusCode).toBe(200);
    expect(acct2.calls).toEqual(['req-other']);

    // New streamed turn for buyerA while acct1 is failing routes to acct2 and binds resp_acct2_streamed -> acct2.
    const rStream = await sendResponsesTurn(handler, buyerA, 'req-stream', {
      model: 'gpt-5',
      stream: true,
      input: 'start on acct2',
    });
    expect(rStream.statusCode).toBe(200);
    expect(acct2.calls).toEqual(['req-other', 'req-stream']);

    // Even after acct1 recovers and would normally be picked first, buyerA's continuation of resp_acct2_streamed stays strictly on acct2!
    acct1.provider.serviceHealth = {};
    const rStreamCont = await sendResponsesTurn(handler, buyerA, 'req-stream-cont', {
      model: 'gpt-5',
      previous_response_id: 'resp_acct2_streamed',
      input: 'continue on acct2',
    });
    expect(rStreamCont.statusCode).toBe(200);
    expect(acct1.calls).toEqual(['req-1']);
    expect(acct2.calls).toEqual(['req-other', 'req-stream', 'req-stream-cont']);
  });
});
