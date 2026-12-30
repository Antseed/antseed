import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Interface, Transaction } from 'ethers';
import type { Provider } from '@antseed/node';
import { applyExtendedPricing, buildSellerPluginRuntimeEnv } from '../../apps/cli/src/cli/commands/seller/start.js';
import { configFromObject } from '../../apps/cli/src/config/loader.js';
import openaiPlugin from '../../plugins/provider-openai/src/index.js';
import { usePaymentNetwork } from './helpers/payment-network.js';

/** Token counts the upstream reports: fresh input without cache writes, cache hits, cache writes, and output. */
type Tokens = { fresh: number; cached: number; written: number; output: number };
type Api = 'messages' | 'chat' | 'responses';

const PRICING = {
  inputUsdPerMillion: 1, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.25, cacheWriteUsdPerMillion: 1.25,
  contextTiers: [
    { aboveInputTokens: 16_000, inputUsdPerMillion: 2, outputUsdPerMillion: 8, cachedInputUsdPerMillion: 0.5, cacheWriteUsdPerMillion: 2.5 },
    // Names no cache prices: cache hits and writes cost this tier's input price.
    { aboveInputTokens: 20_000, inputUsdPerMillion: 3, outputUsdPerMillion: 12 },
  ],
};
const CAPABILITIES = { contextWindow: 128_000, maxPromptTokens: 100_000, quantization: 'fp8' };

/** Every cost is worked out by hand from PRICING, in millionths of a USDC. */
const CASES: Record<string, { tokens: Tokens; cost: bigint }> = {
  // 15,999 × 1 + 100 × 4
  below: { tokens: { fresh: 15_999, cached: 0, written: 0, output: 100 }, cost: 16_399n },
  // 16,000 × 1 + 100 × 4: a tier starts above its threshold.
  exact: { tokens: { fresh: 16_000, cached: 0, written: 0, output: 100 }, cost: 16_400n },
  // 16,001 × 2 + 100 × 8
  above: { tokens: { fresh: 16_001, cached: 0, written: 0, output: 100 }, cost: 32_802n },
  // 2,000 × 1 + 4,000 × 0.25 + 3,000 × 1.25 + 100 × 4
  writes: { tokens: { fresh: 2_000, cached: 4_000, written: 3_000, output: 100 }, cost: 7_150n },
  // 16,002 in all: 4,000 × 2 + 6,000 × 0.5 + 6,002 × 2.5 + 100 × 8
  writesAbove: { tokens: { fresh: 4_000, cached: 6_000, written: 6_002, output: 100 }, cost: 26_805n },
  // 21,000 in all: (1,000 + 10,000 + 10,000) × 3 + 100 × 12
  secondTier: { tokens: { fresh: 1_000, cached: 10_000, written: 10_000, output: 100 }, cost: 64_200n },
};
/** More input than a request of a few words has. */
const UNCOUNTED: Tokens = { fresh: 60_000, cached: 0, written: 0, output: 100 };
const CASE_COST = Object.values(CASES).reduce((sum, { cost }) => sum + cost, 0n);

const sse = (events: Array<Record<string, unknown>>, named: boolean): string =>
  events.map((event) => `${named ? `event: ${String(event['type'])}\n` : ''}data: ${JSON.stringify(event)}\n\n`).join('');

/** The upstream's answer in the API it was asked in, with usage the way that API reports it. */
function answer(api: Api, stream: boolean, { fresh, cached, written, output }: Tokens): string {
  const input = fresh + cached + written;
  if (api === 'messages') {
    const usage = { input_tokens: fresh, cache_read_input_tokens: cached, cache_creation_input_tokens: written };
    const message = { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', stop_reason: null, stop_sequence: null };
    if (!stream) return JSON.stringify({ ...message, content: [{ type: 'text', text: 'Hi.' }], stop_reason: 'end_turn', usage: { ...usage, output_tokens: output } });
    return sse([
      { type: 'message_start', message: { ...message, content: [], usage: { ...usage, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: output } },
      { type: 'message_stop' },
    ], true);
  }
  if (api === 'chat') {
    const usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: written } };
    const chat = { id: 'chat_1', created: 1, model: 'm' };
    if (!stream) return JSON.stringify({ ...chat, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Hi.' }, finish_reason: 'stop' }], usage });
    return `${sse([
      { ...chat, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi.' }, finish_reason: null }] },
      { ...chat, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { ...chat, object: 'chat.completion.chunk', choices: [], usage },
    ], false)}data: [DONE]\n\n`;
  }
  const item = { id: 'item_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hi.', annotations: [] }] };
  const response = { id: 'resp_1', object: 'response', created_at: 1, model: 'm', status: 'completed', output: [item],
    usage: { input_tokens: input, output_tokens: output, total_tokens: input + output, input_tokens_details: { cached_tokens: cached, cache_write_tokens: written } } };
  if (!stream) return JSON.stringify(response);
  return sse([
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', item_id: 'item_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', item_id: 'item_1', output_index: 0, content_index: 0, delta: 'Hi.' },
    { type: 'response.output_text.done', item_id: 'item_1', output_index: 0, content_index: 0, text: 'Hi.' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ], true);
}

const PATHS: Record<Api, string> = { messages: '/v1/messages', chat: '/v1/chat/completions', responses: '/v1/responses' };
const CLOSE = new Interface(['function close(bytes32 channelId, uint128 finalAmount, bytes metadata, bytes buyerSig) external']);

describe('cache-write prices and context tiers over the real path, from the seller config to the close', () => {
  const network = usePaymentNetwork('extended-pricing');
  let upstream: Server | null = null;
  const upstreamCalls: Array<{ api: Api; name: string }> = [];

  afterEach(async () => {
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
    upstream = null;
    upstreamCalls.length = 0;
  });

  /** An HTTP upstream that answers in all three APIs with the counts of the case the prompt names. */
  async function startUpstream(): Promise<string> {
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        const api = (Object.keys(PATHS) as Api[]).find((key) => PATHS[key] === req.url);
        const name = /case:(\w+)/.exec(body)?.[1];
        if (!api || !name) return void res.writeHead(404).end('{}');
        upstreamCalls.push({ api, name });
        const stream = (JSON.parse(body) as { stream?: boolean }).stream === true;
        res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
        res.end(answer(api, stream, CASES[name]?.tokens ?? UNCOUNTED));
      });
    });
    await new Promise<void>((resolve) => upstream!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  }

  /** The provider `antseed seller start` builds from this config. */
  async function providerFromConfig(baseUrl: string): Promise<Provider> {
    const config = configFromObject({ seller: { providers: { main: {
      plugin: 'openai',
      baseUrl,
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 },
      services: {
        // Served in every API as the buyer sends it, and in Chat alone, so the buyer translates the others.
        native: { pricing: PRICING, capabilities: CAPABILITIES, extraProtocols: ['anthropic-messages', 'openai-responses'] },
        translated: { pricing: PRICING, capabilities: CAPABILITIES },
        flat: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } },
      },
    } } } });
    const provider = await openaiPlugin.createProvider({ ...buildSellerPluginRuntimeEnv(config.seller, 'main'), OPENAI_API_KEY: 'test', OPENAI_BASE_URL: baseUrl });
    applyExtendedPricing(provider, config.seller.providers['main']!);
    return provider;
  }

  it('announces them with the prompt limit and quantization, and signs exactly the price of every answer, once', async () => {
    await network.setupRpc();
    const { port, discoveredSeller } = await network.setupProxyNetwork(await providerFromConfig(await startUpstream()));
    const buyer = network.buyerNode!.buyerPaymentManager!;
    const seller = discoveredSeller.peerId;

    // What the buyer sees: the newest listing, whole.
    expect(discoveredSeller.metadata?.version).toBe(22);
    const provider = discoveredSeller.providers[0]!;
    for (const service of ['native', 'translated']) {
      expect(discoveredSeller.providerPricing![provider]!.services![service]).toEqual(PRICING);
      expect(discoveredSeller.providerServiceCapabilities![provider]!.services[service]).toMatchObject(CAPABILITIES);
    }

    const ask = async (service: string, api: Api, stream: boolean, name: string) => {
      // As long as the most input a case reports: the buyer counts it by the request.
      const prompt = [{ role: 'user', content: `case:${name} ${'word '.repeat(21_000)}` }];
      const response = await fetch(`http://127.0.0.1:${port}${PATHS[api]}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: `${seller}@${service}`, stream,
          ...(api === 'responses' ? { input: prompt, max_output_tokens: 200 } : { messages: prompt, max_tokens: 200 }),
          ...(api === 'chat' && stream ? { stream_options: { include_usage: true } } : {}),
        }),
      });
      return { status: response.status, headers: response.headers, body: await response.text() };
    };

    let owed = 0n;
    for (const service of ['native', 'translated']) {
      for (const api of Object.keys(PATHS) as Api[]) {
        for (const stream of [false, true]) {
          for (const [name, { cost }] of Object.entries(CASES)) {
            const label = `${service}, ${api}, ${stream ? 'streamed' : 'whole'}, ${name}`;
            const { status, headers, body } = await ask(service, api, stream, name);
            expect(status, `${label}: ${body}`).toBe(200);
            expect(body, label).toContain('Hi.');
            expect(upstreamCalls.at(-1), label).toEqual({ api: service === 'native' ? api : 'chat', name });
            if (!stream) expect(Math.round(Number(headers.get('x-antseed-estimated-cost-usd')) * 1e6), `${label}: the cost the buyer is shown`).toBe(Number(cost));
            owed += cost;
            await vi.waitFor(() => expect(buyer.getCumulativeAmount(seller), `${label}: signed`).toBe(owed), { timeout: 5_000, interval: 10 });
            expect(buyer.getVerifiedCost(seller), `${label}: verified`).toBe(owed);
          }
        }
      }
    }
    expect(owed).toBe(12n * CASE_COST);
    expect(upstreamCalls).toHaveLength(72);

    // The seller settles exactly that on the chain.
    const result = await network.buyerNode!.requestChannelClose(seller);
    expect(result.status, JSON.stringify(result)).toBe('closed');
    const closes = network.rpcCallLog
      .filter(({ method }) => method === 'eth_sendRawTransaction')
      .map(({ params }) => CLOSE.parseTransaction(Transaction.from(String(params[0]))))
      .filter((call) => call !== null);
    expect(closes.map(({ args }) => args['finalAmount'])).toEqual([owed]);
  }, 120_000);

  it('shows no cost for an answer that reports more input than the buyer counts', async () => {
    await network.setupRpc();
    const { port, discoveredSeller } = await network.setupProxyNetwork(await providerFromConfig(await startUpstream()));
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: `${discoveredSeller.peerId}@native`, max_tokens: 200, messages: [{ role: 'user', content: 'case:short' }] }),
    });
    expect(response.status, await response.text()).toBe(200);
    const shown = ['extended-pricing', 'estimated-cost-usd', 'input-usd-per-million'].map((name) => response.headers.get(`x-antseed-${name}`));
    // The base price, marked as not the whole story.
    expect(shown).toEqual(['1', null, '1']);
    // It is signed later: 60,000 × 3 + 100 × 12.
    await vi.waitFor(() => expect(network.buyerNode!.buyerPaymentManager!.getCumulativeAmount(discoveredSeller.peerId)).toBe(181_200n), { timeout: 5_000, interval: 10 });
  }, 120_000);
});
