import { describe, expect, it } from 'vitest';
import { SellerSessionTracker } from '../src/metering/seller-session-tracker.js';
import { ReceiptGenerator } from '../src/metering/receipt-generator.js';
import type { MeteringStorage } from '../src/metering/storage.js';
import type { Identity } from '../src/p2p/identity.js';
import type { ServiceTokenPricing } from '../src/interfaces/seller-provider.js';
import type { MeteringEvent, UsageReceipt } from '../src/types/metering.js';

function track(receipts: UsageReceipt[], events: MeteringEvent[] = []): SellerSessionTracker {
  const metering = {
    insertEvent(event: MeteringEvent) { events.push(event); },
    insertReceipt(receipt: UsageReceipt) { receipts.push(receipt); },
    upsertSession() {},
  } as unknown as MeteringStorage;
  const signer = { peerId: 'seller', sign: () => 'f'.repeat(128) };
  return new SellerSessionTracker(
    { peerId: 'seller' } as Identity,
    metering,
    new ReceiptGenerator(signer),
    {},
    { onSessionUpdated() {}, onSessionFinalized() {} },
  );
}

async function receiptCost(
  pricing: ServiceTokenPricing,
  providerUsage?: { inputTokens: number; outputTokens: number; freshInputTokens?: number; cachedInputTokens?: number },
  responseBody = new Uint8Array(),
): Promise<number> {
  const receipts: UsageReceipt[] = [];
  const tracker = track(receipts);
  await tracker.recordMetering({
    buyerPeerId: 'buyer',
    providerName: 'codex',
    pricing,
    request: { requestId: 'r1', method: 'POST', path: '/v1/responses', headers: {}, body: new Uint8Array() },
    statusCode: 200,
    latencyMs: 10,
    inputBytes: 0,
    outputBytes: 0,
    responseBody,
    ...(providerUsage ? { providerUsage } : {}),
  });
  tracker.clearTimers();
  expect(receipts).toHaveLength(1);
  return receipts[0]!.costCents;
}

describe('seller receipt cost', () => {
  const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.1 };

  it('prices cached input at the cached rate, like the channel charge', async () => {
    // 10K fresh × $1/M + 90K cached × $0.1/M + 1K output × $10/M = $0.029.
    const cost = await receiptCost(pricing, { inputTokens: 100_000, outputTokens: 1_000, freshInputTokens: 10_000, cachedInputTokens: 90_000 });
    expect(cost).toBe(3);
  });

  it('reads a split Messages stream itself as a service with context tiers is billed', async () => {
    const stream = [
      { type: 'message_start', message: { usage: { input_tokens: 100_000, cache_read_input_tokens: 50_000, output_tokens: 1 } } },
      { type: 'message_delta', usage: { cache_creation_input_tokens: 30_000, output_tokens: 1_000 } },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
    // Only the whole 180K reach the tier: 180K × $10/M + 1K × $20/M = $1.82.
    const tiered = { inputUsdPerMillion: 1, outputUsdPerMillion: 10, contextTiers: [{ aboveInputTokens: 160_000, inputUsdPerMillion: 10, outputUsdPerMillion: 20 }] };
    expect(await receiptCost(tiered, undefined, new TextEncoder().encode(stream))).toBe(182);
  });

  it('takes fresh input as input minus cached when the usage leaves it out', async () => {
    const cost = await receiptCost(pricing, { inputTokens: 100_000, outputTokens: 1_000, cachedInputTokens: 90_000 });
    expect(cost).toBe(3);
  });

  it('prices cached input at the input rate when no cached rate is set', async () => {
    // 100K input × $1/M + 1K output × $10/M = $0.11.
    const cost = await receiptCost(
      { inputUsdPerMillion: 1, outputUsdPerMillion: 10 },
      { inputTokens: 100_000, outputTokens: 1_000, freshInputTokens: 10_000, cachedInputTokens: 90_000 },
    );
    expect(cost).toBe(11);
  });
});

describe('seller receipt for a request without a usage report', () => {
  const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
  const encoder = new TextEncoder();
  const screenshot = 'A'.repeat(1_000_000);
  const body = encoder.encode(JSON.stringify({
    model: 'test-model',
    messages: [{ role: 'user', content: [
      { type: 'text', text: 'What is on my screen?' },
      ...Array.from({ length: 10 }, () => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: screenshot } })),
    ] }],
  }));

  async function record(statusCode: number, responseBody: Uint8Array) {
    const receipts: UsageReceipt[] = [];
    const tracker = track(receipts);
    await tracker.recordMetering({
      buyerPeerId: 'buyer',
      providerName: 'p',
      pricing,
      request: { requestId: 'r1', method: 'POST', path: '/v1/messages', headers: {}, body },
      statusCode,
      latencyMs: 10,
      inputBytes: body.length,
      outputBytes: responseBody.length,
      responseBody,
    });
    tracker.clearTimers();
    expect(receipts).toHaveLength(1);
    return receipts[0]!;
  }

  it('prices a failed request at nothing, however large its body', async () => {
    const receipt = await record(400, encoder.encode(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad image' } })));
    expect(receipt.tokens.totalTokens).toBe(0);
    expect(receipt.costCents).toBe(0);
  });

  it('counts each image of a delivered answer as a flat allowance, not by its base64 size', async () => {
    const receipt = await record(200, encoder.encode(JSON.stringify({ content: [{ type: 'text', text: 'A desktop.' }] })));
    // Ten 1 MB images by bytes would be about 2.5M tokens.
    expect(receipt.tokens.inputTokens).toBeGreaterThan(10 * 1_000);
    expect(receipt.tokens.inputTokens).toBeLessThan(20_000);
  });
});

describe('seller record of an answer the channel billed nothing for', () => {
  const pricing = { inputUsdPerMillion: 5, outputUsdPerMillion: 25 };
  const encoder = new TextEncoder();
  const requestBody = encoder.encode(JSON.stringify({ model: 'test-model', input: 'Write a long story.', stream: true }));
  // A Responses stream that ended without its usage event: 25,000 small deltas, each wrapped in ~150 bytes of SSE framing.
  const delta = (i: number) => `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: i, item_id: 'msg_0123456789abcdef', output_index: 0, content_index: 0, delta: ' word' })}\n\n`;
  const responseBody = encoder.encode(Array.from({ length: 25_000 }, (_, i) => delta(i)).join(''));

  const zeroUsage = { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 };

  async function record(usage: { billedUsage?: typeof zeroUsage; providerUsage?: typeof zeroUsage }) {
    const receipts: UsageReceipt[] = [];
    const events: MeteringEvent[] = [];
    const tracker = track(receipts, events);
    await tracker.recordMetering({
      buyerPeerId: 'buyer',
      providerName: 'p',
      pricing,
      request: { requestId: 'r1', method: 'POST', path: '/v1/responses', headers: { accept: 'text/event-stream' }, body: requestBody },
      statusCode: 200,
      latencyMs: 120_000,
      inputBytes: requestBody.length,
      outputBytes: responseBody.length,
      responseBody,
      ...usage,
    });
    tracker.clearTimers();
    expect(events).toHaveLength(1);
    expect(receipts).toHaveLength(1);
    return { event: events[0]!, receipt: receipts[0]! };
  }

  it('records the usage the channel billed (none), not the stream bytes divided by four', async () => {
    // What the seller handler passes: the usage the channel charge was computed from.
    const { event, receipt } = await record({ billedUsage: zeroUsage });
    // By bytes this answer would be over 1M output tokens, about $30 at this price.
    expect(responseBody.length / 4).toBeGreaterThan(1_000_000);
    expect(event.tokens.outputTokens).toBe(0);
    expect(event.tokens.totalTokens).toBe(0);
    expect(receipt.tokens.totalTokens).toBe(0);
    expect(receipt.costCents).toBe(0);
  });

  it('still estimates from the bytes when a caller passes only a pre-parsed usage with no figure', async () => {
    const { event } = await record({ providerUsage: zeroUsage });
    expect(event.tokens.method).toBe('content-length');
    expect(event.tokens.outputTokens).toBe(Math.round(responseBody.length / 4));
  });
});
