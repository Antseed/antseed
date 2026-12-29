/**
 * Inference receipts for a streamed answer: the seller hashes the stream it
 * sent and the buyer the stream it received, frame by frame, and the receipt
 * goes in only when the two agree. The real buyer and seller stacks; only the
 * chain is faked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashInferenceReceipt, receiptRootFromProof } from '@antseed/protocol/inference-receipt';
import { CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1 } from '@antseed/protocol/messages';
import { readReceiptRoot } from '@antseed/protocol/signatures';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import { ANTSEED_STREAMING_RESPONSE_HEADER, type SerializedHttpRequest, type SerializedHttpResponse } from '../src/types/http.js';
import { setupBuyerSellerStack, type BuyerSellerStack } from './helpers/buyer-seller-stack.js';

const PRICE = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
/** 20,000 input tokens and 40 output tokens at PRICE. */
const STREAM_COST = 60_600n;
const WORKERS = '0x' + 'ab'.repeat(20);

const encoder = new TextEncoder();
const event = (name: string, data: Record<string, unknown>): string => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
/** An Anthropic Messages stream whose text is `text`. */
const messageStream = (text: string): string[] => [
  event('message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model: 'chat-model', content: [], usage: { input_tokens: 20_000, output_tokens: 1 } } }),
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }),
  event('content_block_stop', { index: 0 }),
  event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } }),
  event('message_stop', {}),
];

type Stream = NonNullable<Provider['handleRequestStream']>;

const stream: Stream = async (request: SerializedHttpRequest, callbacks: ProviderStreamCallbacks): Promise<SerializedHttpResponse> => {
  const events = messageStream(`answer to ${request.requestId}`);
  const start: SerializedHttpResponse = {
    requestId: request.requestId,
    statusCode: 200,
    headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
    body: new Uint8Array(0),
  };
  callbacks.onResponseStart(start);
  for (const data of events) await callbacks.onResponseChunk({ requestId: request.requestId, data: encoder.encode(data), done: false });
  await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
  return { ...start, body: encoder.encode(events.join('')) };
};

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

describe('inference receipts for streamed answers', () => {
  it('each streamed response gets a receipt the buyer signs in', async () => {
    const stack = setupBuyerSellerStack({
      sellerPricing: { defaults: PRICE },
      announced: {
        providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } },
        providerServiceApiProtocols: { venice: { services: { 'chat-model': ['anthropic-messages'] } } },
      },
      usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 },
      maxPerRequestUsdc: 300_000n,
      maxReserveAmountUsdc: 1_000_000n,
      provider: { serviceApiProtocols: { 'chat-model': ['anthropic-messages'] }, handleRequestStream: stream },
      workersContractAddress: WORKERS,
      buyerCapabilities: [CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1],
    });
    stacks.push(stack);

    for (let n = 1; n <= 3; n += 1) {
      const response = await stack.send({
        ...stack.chat(`stream-${n}`),
        path: '/v1/messages',
        body: encoder.encode(JSON.stringify({ model: 'chat-model', stream: true, max_tokens: 1_000, messages: [{ role: 'user', content: 'hi' }] })),
      });
      expect(response.statusCode).toBe(200);
      expect(new TextDecoder().decode(response.body)).toContain(`answer to stream-${n}`);
      await stack.settle();
    }

    const channelId = stack.channelId();
    expect(stack.sellerBilled()).toBe(STREAM_COST * 3n);
    expect(stack.totalSigned()).toBe(STREAM_COST * 3n);
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(3);
    expect(stack.getLatestBlockTimestamp).toHaveBeenCalled();
    const hashes = new Set<string>();
    for (let index = 1; index <= 3; index += 1) {
      const proof = stack.seller.getInferenceProof(channelId, index)!;
      expect(proof.receipt.cost).toBe(STREAM_COST);
      expect(proof.receipt.servedAt).toBe(stack.chainTimestampSecs);
      expect(receiptRootFromProof(hashInferenceReceipt(proof.receipt), proof.receipt.index, proof.siblings)).toBe(readReceiptRoot(proof.metadata));
      hashes.add(proof.receipt.responseHash);
    }
    // Three different answers.
    expect(hashes.size).toBe(3);
  }, 60_000);

  it('signs receipts for live-forwarded streams with non-empty opening start.body', async () => {
    const openingBodyStream: Stream = async (request, callbacks) => {
      const events = messageStream(`live answer to ${request.requestId}`);
      const start: SerializedHttpResponse = {
        requestId: request.requestId,
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
        body: encoder.encode(events[0]!),
      };
      callbacks.onResponseStart(start);
      for (const data of events.slice(1)) await callbacks.onResponseChunk({ requestId: request.requestId, data: encoder.encode(data), done: false });
      await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
      return { ...start, body: encoder.encode(events.join('')) };
    };

    const stack = setupBuyerSellerStack({
      sellerPricing: { defaults: PRICE },
      announced: {
        providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } },
        providerServiceApiProtocols: { venice: { services: { 'chat-model': ['anthropic-messages'] } } },
      },
      usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 },
      maxPerRequestUsdc: 300_000n,
      maxReserveAmountUsdc: 1_000_000n,
      provider: { serviceApiProtocols: { 'chat-model': ['anthropic-messages'] }, handleRequestStream: openingBodyStream },
      workersContractAddress: WORKERS,
      buyerCapabilities: [CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1],
    });
    stacks.push(stack);

    const stripEstimatedCost = (sse: string): string => sse.replace(/,"estimated_cost":[0-9.]+/g, '');
    for (let n = 1; n <= 2; n += 1) {
      const expectedEvents = messageStream(`live answer to live-${n}`);
      let sawStart = false;
      let startBody = '';
      const chunkBodies: string[] = [];
      const response = await stack.send(
        {
          ...stack.chat(`live-${n}`),
          path: '/v1/messages',
          body: encoder.encode(JSON.stringify({ model: 'chat-model', stream: true, max_tokens: 1_000, messages: [{ role: 'user', content: 'hi' }] })),
        },
        undefined,
        {
          onResponseStart: (res) => {
            sawStart = true;
            startBody = new TextDecoder().decode(res.body);
          },
          onResponseChunk: (chunk) => {
            chunkBodies.push(new TextDecoder().decode(chunk.data));
          },
        },
      );
      expect(response.statusCode).toBe(200);
      expect(sawStart).toBe(true);
      expect(stripEstimatedCost(startBody)).toBe(expectedEvents[0]);
      expect(chunkBodies.join('')).not.toContain('event: message_start');
      expect(stripEstimatedCost(startBody + chunkBodies.join(''))).toBe(expectedEvents.join(''));
      await stack.settle();
    }

    const channelId = stack.channelId();
    expect(stack.sellerBilled()).toBe(STREAM_COST * 2n);
    expect(stack.totalSigned()).toBe(STREAM_COST * 2n);
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(2);
    expect(stack.getLatestBlockTimestamp).toHaveBeenCalled();
    for (let index = 1; index <= 2; index += 1) {
      const proof = stack.seller.getInferenceProof(channelId, index)!;
      expect(proof.receipt.cost).toBe(STREAM_COST);
      expect(proof.receipt.servedAt).toBe(stack.chainTimestampSecs);
      expect(receiptRootFromProof(hashInferenceReceipt(proof.receipt), proof.receipt.index, proof.siblings)).toBe(readReceiptRoot(proof.metadata));
    }
  }, 60_000);

  it('hashes the opening stream headers when the provider returns different final headers', async () => {
    const mismatchedHeaderStream: Stream = async (request, callbacks) => {
      const events = messageStream(`header-check ${request.requestId}`);
      const start: SerializedHttpResponse = {
        requestId: request.requestId,
        statusCode: 200,
        headers: {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          [ANTSEED_STREAMING_RESPONSE_HEADER]: '1',
        },
        body: new Uint8Array(0),
      };
      callbacks.onResponseStart(start);
      for (const data of events) await callbacks.onResponseChunk({ requestId: request.requestId, data: encoder.encode(data), done: false });
      await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
      // Provider returns different exposed headers than those sent at stream start (omitting cache-control, adding a late x-antseed header).
      return {
        requestId: request.requestId,
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream', 'x-antseed-late': '1' },
        body: encoder.encode(events.join('')),
      };
    };

    const stack = setupBuyerSellerStack({
      sellerPricing: { defaults: PRICE },
      announced: {
        providerPricing: { venice: { defaults: PRICE, services: { 'chat-model': PRICE } } },
        providerServiceApiProtocols: { venice: { services: { 'chat-model': ['anthropic-messages'] } } },
      },
      usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 },
      maxPerRequestUsdc: 300_000n,
      maxReserveAmountUsdc: 1_000_000n,
      provider: { serviceApiProtocols: { 'chat-model': ['anthropic-messages'] }, handleRequestStream: mismatchedHeaderStream },
      workersContractAddress: WORKERS,
      buyerCapabilities: [CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1],
    });
    stacks.push(stack);

    const response = await stack.send({
      ...stack.chat('hdr-mismatch-1'),
      path: '/v1/messages',
      body: encoder.encode(JSON.stringify({ model: 'chat-model', stream: true, max_tokens: 1_000, messages: [{ role: 'user', content: 'hi' }] })),
    });
    expect(response.statusCode).toBe(200);
    await stack.settle();

    const channelId = stack.channelId();
    expect(stack.sellerBilled()).toBe(STREAM_COST);
    expect(stack.totalSigned()).toBe(STREAM_COST);
    expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(1);
    const proof = stack.seller.getInferenceProof(channelId, 1)!;
    expect(proof.receipt.cost).toBe(STREAM_COST);
    expect(proof.receipt.servedAt).toBe(stack.chainTimestampSecs);
    expect(receiptRootFromProof(hashInferenceReceipt(proof.receipt), proof.receipt.index, proof.siblings)).toBe(readReceiptRoot(proof.metadata));
  }, 60_000);
});
