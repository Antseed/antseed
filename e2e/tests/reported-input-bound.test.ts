import { describe, expect, it, vi } from 'vitest';
import type { SerializedHttpRequest, SerializedHttpResponse } from '@antseed/node';
import { MockOpenAIChatProvider } from './helpers/mock-openai-provider.js';
import { usePaymentNetwork } from './helpers/payment-network.js';

/** A chat upstream that answers after `delayMs` with the given usage figure. */
class SlowChatProvider extends MockOpenAIChatProvider {
  constructor(public delayMs: number, public promptTokens: number) { super(); }

  override async handleRequest(req: SerializedHttpRequest): Promise<SerializedHttpResponse> {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    const answer = await super.handleRequest(req);
    const body = JSON.parse(Buffer.from(answer.body).toString());
    body.usage = { prompt_tokens: this.promptTokens, completion_tokens: 6, total_tokens: this.promptTokens + 6 };
    return { ...answer, body: Buffer.from(JSON.stringify(body)) };
  }
}

describe('input counted for a slow answer', () => {
  const network = usePaymentNetwork('input-bound');

  it('signs for at most 2,000,000 tokens added to a short request\'s input, however long the answer took', async () => {
    await network.setupRpc();
    // $1 per million input tokens; the answer comes after 20 seconds.
    const { provider, discoveredSeller } = await network.setupProxyNetwork(new SlowChatProvider(20_000, 4_000_000));
    const send = () => network.buyerNode!.sendRequest(discoveredSeller, {
      requestId: crypto.randomUUID(),
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ model: 'gpt-4.1', messages: [{ role: 'user', content: 'hi' }] })),
    });
    const bpm = network.buyerNode!.buyerPaymentManager!;
    const amounts = () => `verified ${bpm.getVerifiedCost(discoveredSeller.peerId)}, signed ${bpm.getCumulativeAmount(discoveredSeller.peerId)}`;
    const started = Date.now();
    expect((await send()).statusCode).toBe(200);
    await vi.waitFor(() => expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBeGreaterThan(0n), { timeout: 10_000 });
    // The seller's claim reaches the buyer after the answer: give it time to be signed.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    console.log(`answer after ${Date.now() - started}ms: ${amounts()} (USDC base units)`);
    const verified = bpm.getVerifiedCost(discoveredSeller.peerId);
    const signed = bpm.getCumulativeAmount(discoveredSeller.peerId);
    // Later answers come at once and report 10 input tokens.
    provider.delayMs = 0;
    provider.promptTokens = 10;
    for (let i = 0; i < 3; i++) {
      expect((await send()).statusCode).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      console.log(`after ${i + 2} answers: ${amounts()}`);
    }
    // At $1 per million: the request's bytes plus 2,000,000 added input tokens and 6 output
    // tokens, with the buyer's cost tolerance (1.4) on top, then the overdraft window ($0.10).
    expect(verified).toBeLessThanOrEqual(2_801_000n);
    expect(signed).toBeLessThanOrEqual(verified + 100_000n);
  }, 90_000);
});
