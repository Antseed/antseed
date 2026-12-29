import { describe, expect, it, vi } from 'vitest';
import type { SerializedHttpRequest, SerializedHttpResponse } from '@antseed/node';
import { MockOpenAIChatProvider } from './helpers/mock-openai-provider.js';
import { usePaymentNetwork } from './helpers/payment-network.js';

/** A chat upstream that answers after `delayMs` with the given usage figure. */
class SlowChatProvider extends MockOpenAIChatProvider {
  constructor(private readonly delayMs: number, private readonly promptTokens: number) { super(); }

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
    // $1 per million input and output tokens; the answer comes after 20 seconds.
    const { discoveredSeller } = await network.setupProxyNetwork(new SlowChatProvider(20_000, 4_000_000));
    const body = Buffer.from(JSON.stringify({ model: 'gpt-4.1', messages: [{ role: 'user', content: 'hi' }] }));
    const response = await network.buyerNode!.sendRequest(discoveredSeller, {
      requestId: crypto.randomUUID(),
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(response.statusCode).toBe(200);

    // The buyer's own cost: the request's bytes plus 2,000,000 added input tokens, and 6 output
    // tokens. It verifies the seller's claim up to the 1.4 cost tolerance of that, and signs the
    // overdraft window of this network's buyer (maxPerRequestUsdc, $0.10) on top.
    const ownCost = body.length + 2_000_000 + 6;
    const verified = BigInt(Math.ceil(ownCost * 1.4));
    const bpm = network.buyerNode!.buyerPaymentManager!;
    await vi.waitFor(() => expect(bpm.getVerifiedCost(discoveredSeller.peerId)).toBe(verified), { timeout: 10_000 });
    await vi.waitFor(() => expect(bpm.getCumulativeAmount(discoveredSeller.peerId)).toBe(verified + 100_000n), { timeout: 10_000 });
  }, 90_000);
});
