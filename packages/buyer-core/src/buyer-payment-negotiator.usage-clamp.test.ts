import { describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { ConnectionState, toPeerId } from '@antseed/protocol';
import type { NeedAuthPayload, SpendingAuthPayload } from '@antseed/protocol/messages';
import { BuyerPaymentManager } from './buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from './buyer-payment-negotiator.js';
import { CHANNEL_STATUS, type BuyerChannelStore, type StoredChannel } from './channel-store-types.js';
import { boundCutOffUsage, clampBilledUsage, usageForBilling } from './estimated-usage.js';
import type { BuyerConnection, BuyerPeerView } from './interfaces.js';
import type { PaymentMux } from './payment-mux.js';
import { computeCostUsdc } from './pricing.js';

const encoder = new TextEncoder();
const SELLER = toPeerId('5e'.repeat(20));
const PRICING = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
const WINDOW = 500_000n;
const RESERVE = 1_000_000n;
const DEPOSIT = 100_000_000n;

function memoryChannelStore() {
  const channels = new Map<string, StoredChannel>();
  const store = {
    upsertChannel: (channel: StoredChannel) => { channels.set(channel.sessionId, channel); },
    getChannel: (id: string) => channels.get(id) ?? null,
    getActiveChannelByPeerAndBuyer: (peerId: string, role: string, buyer: string) =>
      [...channels.values()].find((c) =>
        c.peerId === peerId && c.role === role && c.buyerEvmAddr === buyer && c.status === CHANNEL_STATUS.ACTIVE) ?? null,
    getActiveChannelsByBuyer: () => [],
    replaceMetadataServiceTotals: () => {},
  } as unknown as BuyerChannelStore;
  return { store, channels };
}

async function createBuyerHarness() {
  const wallet = Wallet.createRandom();
  const identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), wallet };
  const { store, channels } = memoryChannelStore();
  const bpm = new BuyerPaymentManager(
    identity,
    {
      rpcUrl: 'http://127.0.0.1:8545',
      depositsContractAddress: `0x${'dd'.repeat(20)}`,
      channelsContractAddress: `0x${'cc'.repeat(20)}`,
      usdcAddress: `0x${'ee'.repeat(20)}`,
      identityRegistryAddress: `0x${'ff'.repeat(20)}`,
      chainId: 31337,
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: WINDOW,
      maxReserveAmountUsdc: RESERVE,
      dataDir: '/nonexistent',
    },
    store,
  );
  vi.spyOn(bpm, 'getBalance').mockResolvedValue({ available: DEPOSIT, reserved: RESERVE });
  bpm.setChannelDepositReader(async () => RESERVE);

  const sent: SpendingAuthPayload[] = [];
  const mux = {
    sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); },
    sendReserveAuth: () => {},
    sendsOver: () => true,
  } as unknown as PaymentMux;

  const channelId = await bpm.authorizeSpending(SELLER, mux, 10_000n, RESERVE, PRICING);
  await bpm.handleAuthAck(SELLER, { channelId });
  sent.length = 0;

  const negotiator = new BuyerPaymentNegotiator(
    identity,
    bpm,
    null,
    null,
    store,
    {},
    { emit: vi.fn(() => true) },
  );
  // Mark peer locked and wire the test mux so sendPostResponseAuthTo drives the real production path.
  vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
  (negotiator as unknown as { _lockedPeers: Set<string> })._lockedPeers.add(SELLER);

  const conn = {
    state: ConnectionState.Open,
    send: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as BuyerConnection;

  const peer: BuyerPeerView = {
    peerId: SELLER,
    defaultInputUsdPerMillion: PRICING.inputUsdPerMillion,
    defaultOutputUsdPerMillion: PRICING.outputUsdPerMillion,
  };

  return { bpm, negotiator, peer, mux, conn, sent, channelId, channels };
}

describe('BuyerPaymentNegotiator reported usage clamping', () => {
  it('clamps inflated completion_tokens to the request output limit and prevents top-ups end-to-end', async () => {
    const { bpm, negotiator, peer, mux, conn, sent, channelId } = await createBuyerHarness();
    const topUpSpy = vi.spyOn(bpm, 'topUpReserve');

    const requestBody = encoder.encode(JSON.stringify({
      model: 'claude',
      max_tokens: 100,
      stream: true,
      messages: [{ role: 'user', content: 'Say hello in ten words.' }],
    }));
    const responseBody = encoder.encode([
      `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Hello there, friendly buyer on the peer network today.' }, finish_reason: 'stop' }] })}\n\n`,
      `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 15, completion_tokens: 10_000_000, total_tokens: 10_000_015 } })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''));

    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromResponse(
      peer,
      { requestId: 'req-inflated-out', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: responseBody },
      'claude',
      'req-inflated-out',
      requestBody,
    );
    bpm.endPaidRequest(SELLER, 'req-inflated-out', true, true);

    await negotiator.sendPostResponseAuth(peer, conn);

    const maxAllowedCost = computeCostUsdc(15, 100, PRICING);
    expect(sent).toHaveLength(1);
    expect(BigInt(sent[0]!.cumulativeAmount)).toBe(maxAllowedCost);
    expect(bpm.getVerifiedCost(SELLER)).toBe(maxAllowedCost);
    expect(topUpSpy).not.toHaveBeenCalled();

    // A follow-up catch-up NeedAuth demanding 10x the reserve ceiling must not trigger a top-up.
    const catchUp: NeedAuthPayload = {
      channelId,
      requiredCumulativeAmount: (10n * RESERVE).toString(),
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    };
    await bpm.handleNeedAuth(SELLER, catchUp, mux);
    expect(topUpSpy).not.toHaveBeenCalled();
    expect(bpm.getVerifiedCost(SELLER)).toBe(maxAllowedCost);
  });

  it('clamps inflated prompt_tokens and bounds verified cost within standard tolerance without triggering top-ups', async () => {
    const { bpm, negotiator, peer, mux, channelId } = await createBuyerHarness();
    const topUpSpy = vi.spyOn(bpm, 'topUpReserve');
    const spendEvents: Array<{ inputTokens: string; outputTokens: string }> = [];
    bpm.setSpendListener((event) => { spendEvents.push({ inputTokens: event.inputTokens, outputTokens: event.outputTokens }); });

    const requestBody = encoder.encode(JSON.stringify({
      model: 'claude',
      max_tokens: 50,
      messages: [{ role: 'user', content: 'Hello!' }],
    }));
    const responseBody = encoder.encode(JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hi!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50_000_000, completion_tokens: 50_000_000, total_tokens: 100_000_000 },
    }));

    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromResponse(
      peer,
      { requestId: 'req-inflated-both', statusCode: 200, headers: { 'content-type': 'application/json' }, body: responseBody },
      'claude',
      'req-inflated-both',
      requestBody,
    );
    bpm.endPaidRequest(SELLER, 'req-inflated-both', true, true);

    const clampedUsage = clampBilledUsage(
      { inputTokens: 50_000_000, freshInputTokens: 50_000_000, cachedInputTokens: 0, outputTokens: 50_000_000 },
      requestBody,
      responseBody,
    ).usage;
    const exactClampedCost = computeCostUsdc(clampedUsage.freshInputTokens, clampedUsage.outputTokens, PRICING);
    const maxWithTolerance = BigInt(Math.ceil(Number(exactClampedCost) * 1.4));

    const inflatedSellerCost = computeCostUsdc(50_000_000, 50_000_000, PRICING);
    await bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-inflated-both',
      lastRequestCost: inflatedSellerCost.toString(),
      inputTokens: '50000000',
      outputTokens: '50000000',
      requiredCumulativeAmount: inflatedSellerCost.toString(),
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux);

    expect(bpm.getVerifiedCost(SELLER)).toBe(maxWithTolerance);
    expect(bpm.getVerifiedCost(SELLER)).toBeLessThan(200_000n);
    expect(topUpSpy).not.toHaveBeenCalled();
    expect(spendEvents).toHaveLength(1);
    expect(BigInt(spendEvents[0]!.inputTokens)).toBe(BigInt(clampedUsage.inputTokens));
    expect(BigInt(spendEvents[0]!.outputTokens)).toBe(50n);

    // A repeated catch-up NeedAuth still cannot trigger a top-up.
    await bpm.handleNeedAuth(SELLER, {
      channelId,
      requiredCumulativeAmount: (10n * RESERVE).toString(),
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux);
    expect(topUpSpy).not.toHaveBeenCalled();
  });

  it('tracks real chat/messages/responses billing routes without misclassifying them as image requests', async () => {
    const { bpm, negotiator, peer, conn, sent } = await createBuyerHarness();
    const topUpSpy = vi.spyOn(bpm, 'topUpReserve');

    // 1. Capped Chat Completions routed through trackRequestBillingContext must honor max_tokens * n, not 16,384 * n.
    const cappedBody = encoder.encode(JSON.stringify({
      model: 'claude',
      max_tokens: 16,
      n: 4,
      messages: [{ role: 'user', content: 'Hello!' }],
    }));
    negotiator.trackRequestBillingContext(
      { requestId: 'req-routed-cap', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: cappedBody },
      'claude',
      { sellerPeerId: SELLER, provider: 'anthropic', service: 'claude', serviceApiProtocol: 'openai-chat-completions', tokenPricing: PRICING },
    );
    const inflatedChatRes = encoder.encode(JSON.stringify({
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hi!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 15, completion_tokens: 60_000 },
    }));
    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromResponse(
      peer,
      { requestId: 'req-routed-cap', statusCode: 200, headers: { 'content-type': 'application/json' }, body: inflatedChatRes },
      'claude',
      'req-routed-cap',
      cappedBody,
    );
    bpm.endPaidRequest(SELLER, 'req-routed-cap', true, true);
    await negotiator.sendPostResponseAuth(peer, conn);
    expect(BigInt(sent[0]!.cumulativeAmount)).toBe(computeCostUsdc(15, 64, PRICING));
    expect(topUpSpy).not.toHaveBeenCalled();

    // 2. Honest long-context Anthropic Messages routed through trackRequestBillingContext (150k input, 30k output) must NOT clamp to 32k/16k.
    const longPromptBody = encoder.encode(JSON.stringify({
      model: 'claude',
      max_tokens: 64_000,
      messages: [{ role: 'user', content: 'a '.repeat(150_000) }],
    }));
    negotiator.trackRequestBillingContext(
      { requestId: 'req-routed-long', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' }, body: longPromptBody },
      'claude',
      { sellerPeerId: SELLER, provider: 'anthropic', service: 'claude', serviceApiProtocol: 'anthropic-messages', tokenPricing: PRICING },
    );
    const honestLongRes = encoder.encode(JSON.stringify({
      type: 'message',
      content: [{ type: 'text', text: 'Detailed response.' }],
      usage: { input_tokens: 150_000, output_tokens: 30_000 },
    }));
    const prevVerified = bpm.getVerifiedCost(SELLER);
    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromResponse(
      peer,
      { requestId: 'req-routed-long', statusCode: 200, headers: { 'content-type': 'application/json' }, body: honestLongRes },
      'claude',
      'req-routed-long',
      longPromptBody,
    );
    bpm.endPaidRequest(SELLER, 'req-routed-long', true, true);
    await negotiator.sendPostResponseAuth(peer, conn);
    expect(bpm.getVerifiedCost(SELLER) - prevVerified).toBe(computeCostUsdc(150_000, 30_000, PRICING));

    // 3. Routed OpenAI Responses with max_output_tokens honors its explicit output limit, not image bounds.
    const responsesBody = encoder.encode(JSON.stringify({ model: 'gpt-5', input: 'Hello!', max_output_tokens: 40 }));
    negotiator.trackRequestBillingContext(
      { requestId: 'req-routed-responses', method: 'POST', path: '/v1/responses', headers: { 'content-type': 'application/json' }, body: responsesBody },
      'gpt-5',
      { sellerPeerId: SELLER, provider: 'openai', service: 'gpt-5', serviceApiProtocol: 'openai-responses', tokenPricing: PRICING },
    );
    const inflatedResponsesRes = encoder.encode(JSON.stringify({
      object: 'response',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hi!' }] }],
      usage: { input_tokens: 15, output_tokens: 50_000 },
    }));
    const beforeResp = bpm.getVerifiedCost(SELLER);
    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromResponse(
      peer,
      { requestId: 'req-routed-responses', statusCode: 200, headers: { 'content-type': 'application/json' }, body: inflatedResponsesRes },
      'gpt-5',
      'req-routed-responses',
      responsesBody,
      '/v1/responses',
    );
    bpm.endPaidRequest(SELLER, 'req-routed-responses', true, true);
    await negotiator.sendPostResponseAuth(peer, conn);
    expect(bpm.getVerifiedCost(SELLER) - beforeResp).toBe(computeCostUsdc(15, 40, PRICING));
  });

  it('blocks same-protocol, framing, and premature-NeedAuth protocol-lock bypasses on uncapped routed traffic', async () => {
    const pad = 'x'.repeat(256_000);
    const chatSseReq = encoder.encode(JSON.stringify({ model: 'claude', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    const chatJsonReq = encoder.encode(JSON.stringify({ model: 'claude', messages: [{ role: 'user', content: 'hi' }] }));
    const legacySseReq = encoder.encode(JSON.stringify({ model: 'davinci', stream: true, prompt: 'hi' }));
    const legacyJsonReq = encoder.encode(JSON.stringify({ model: 'davinci', prompt: 'hi' }));
    const responsesSseReq = encoder.encode(JSON.stringify({ model: 'gpt-5', stream: true, input: 'hi' }));
    const responsesJsonReq = encoder.encode(JSON.stringify({ model: 'gpt-5', input: 'hi' }));
    const messagesSseReq = encoder.encode(JSON.stringify({ model: 'claude', stream: true, system: 'be brief', messages: [{ role: 'user', content: 'hi' }] }));

    const vectors: Array<{
      name: string;
      path: string;
      protocol: 'openai-chat-completions' | 'openai-completions' | 'openai-responses' | 'anthropic-messages';
      req: Uint8Array;
      contentType: string;
      res: Uint8Array;
      expectedOut?: number;
    }> = [
      {
        name: 'chat SSE with object=text_completion and choice.text',
        path: '/v1/chat/completions',
        protocol: 'openai-chat-completions',
        req: chatSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          `data: ${JSON.stringify({ object: 'text_completion', choices: [{ index: 0, delta: {}, text: pad }] })}\n\n`,
          `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Hi!' }, finish_reason: 'stop' }] })}\n\n`,
          `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 10, completion_tokens: 256_000 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')),
      },
      {
        name: 'chat SSE with leading-space data line, post-[DONE] pad, post-finish_reason pad, and array delta.content',
        path: '/v1/chat/completions',
        protocol: 'openai-chat-completions',
        req: chatSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          ` data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: pad } }] })}\n\n`,
          `\tdata: ${JSON.stringify({ choices: [{ index: 0, delta: { content: pad } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: [{ type: 'output_text', text: pad }] } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hi!' }, finish_reason: 'stop' }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: pad } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 256_000 } })}\n\n`,
          'data: [DONE]\n\n',
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: pad } }] })}\n\n`,
        ].join('')),
      },
      {
        name: 'chat SSE with extra choice index 1, unindexed 2nd choice, or string index when n is unset',
        path: '/v1/chat/completions',
        protocol: 'openai-chat-completions',
        req: chatSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hi!' } }, { delta: { content: pad } }, { index: '1', delta: { content: pad } }, { index: 1, delta: { content: pad } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 256_000 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')),
      },
      {
        name: 'chat SSE carrying choice.message alongside choice.delta',
        path: '/v1/chat/completions',
        protocol: 'openai-chat-completions',
        req: chatSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hi!' }, message: { role: 'assistant', content: pad } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 256_000 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')),
      },
      {
        name: 'chat JSON carrying choice.delta and unindexed 2nd choice alongside choice.message',
        path: '/v1/chat/completions',
        protocol: 'openai-chat-completions',
        req: chatJsonReq,
        contentType: 'application/json',
        res: encoder.encode(JSON.stringify({
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'Hi!' }, delta: { content: pad }, finish_reason: 'stop' },
            { message: { role: 'assistant', content: pad } },
            { index: '0', message: { role: 'assistant', content: pad } },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 256_000 },
        })),
      },
      {
        name: 'stream: true answered with whole JSON body yields 0 generated bytes',
        path: '/v1/chat/completions',
        protocol: 'openai-chat-completions',
        req: chatSseReq,
        contentType: 'application/json',
        res: encoder.encode(JSON.stringify({
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: pad }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 256_000 },
        })),
        expectedOut: 8_192,
      },
      {
        name: 'legacy openai-completions JSON and SSE ignore padded delta/message and count only choice.text',
        path: '/v1/completions',
        protocol: 'openai-completions',
        req: legacyJsonReq,
        contentType: 'application/json',
        res: encoder.encode(JSON.stringify({
          object: 'text_completion',
          choices: [{ index: 0, text: 'Hi!', message: { role: 'assistant', content: pad }, delta: { content: pad } }],
          usage: { prompt_tokens: 10, completion_tokens: 256_000 },
        })),
      },
      {
        name: 'legacy openai-completions SSE stops at [DONE] and ignores delta padding',
        path: '/v1/completions',
        protocol: 'openai-completions',
        req: legacySseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          `data: ${JSON.stringify({ object: 'text_completion', choices: [{ index: 0, text: 'Hi!', delta: { content: pad } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 256_000 } })}\n\n`,
          'data: [DONE]\n\n',
          `data: ${JSON.stringify({ object: 'text_completion', choices: [{ index: 0, text: pad }] })}\n\n`,
        ].join('')),
      },
      {
        name: 'Anthropic SSE ignores bare type=message, mismatched/missing event names, content_block_start body, signature_delta.text, and post-message_stop frames',
        path: '/v1/messages/',
        protocol: 'anthropic-messages',
        req: messagesSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          `event: message\ndata: ${JSON.stringify({ type: 'message', content: [{ type: 'text', text: pad }] })}\n\n`,
          `event: ping\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: pad } })}\n\n`,
          `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: pad } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', content_block: { type: 'text', text: pad } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', content_block: { type: 'thinking', thinking: pad } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', content_block: { type: 'tool_use', name: '', input: { p: pad } } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'signature_delta', signature: 'sig', text: pad } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi!' } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 256_000 } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: pad } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: pad } })}\n\n`,
        ].join('')),
      },
      {
        name: 'Responses SSE with bare object=response, leading-space data, padded response.completed, trailing post-completed delta, non-call item.name, and unknown part type',
        path: '/v1/responses',
        protocol: 'openai-responses',
        req: responsesSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          ` data: ${JSON.stringify({ type: 'response.output_text.delta', delta: pad })}\n\n`,
          `data: ${JSON.stringify({ object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: pad }] }] })}\n\n`,
          `data: ${JSON.stringify({ type: 'response.output_item.added', item: { type: 'message', role: 'assistant', name: pad, content: [] } })}\n\n`,
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hi!' })}\n\n`,
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              object: 'response',
              output: [{ type: 'message', content: [{ type: 'output_text', text: pad }, { type: 'unknown_part', text: pad }] }],
              usage: { input_tokens: 10, output_tokens: 256_000 },
            },
          })}\n\n`,
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: pad })}\n\n`,
        ].join('')),
      },
      {
        name: 'Responses JSON with unknown message part type and unknown reasoning summary type carrying text',
        path: '/v1/responses',
        protocol: 'openai-responses',
        req: responsesJsonReq,
        contentType: 'application/json',
        res: encoder.encode(JSON.stringify({
          object: 'response',
          output: [
            { type: 'message', content: [{ type: 'output_text', text: 'Hi!' }, { type: 'custom_pad', text: pad }] },
            { type: 'reasoning', summary: [{ type: 'encrypted_pad', text: pad }] },
          ],
          usage: { input_tokens: 10, output_tokens: 256_000 },
        })),
      },
      {
        name: 'chat SSE with unclosed trailing pad event at EOF (no newline)',
        path: '/v1/chat/completions',
        protocol: 'openai-chat-completions',
        req: chatSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hi!' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 256_000 } })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: pad } }] })}`,
        ].join('')),
      },
      {
        name: 'chat SSE with unclosed trailing pad event ending in single newline',
        path: '/v1/chat/completions',
        protocol: 'openai-chat-completions',
        req: chatSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hi!' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 256_000 } })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: pad } }] })}\n`,
        ].join('')),
      },
      {
        name: 'Anthropic SSE with unclosed trailing pad event and non-spec event: whitespace/bare reset',
        path: '/v1/messages',
        protocol: 'anthropic-messages',
        req: messagesSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          `event:  content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: pad } })}\n\n`,
          `event: content_block_delta \ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: pad } })}\n\n`,
          `event:\tcontent_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: pad } })}\n\n`,
          `event: content_block_delta\nevent\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: pad } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi!' } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: {}, usage: { input_tokens: 10, output_tokens: 256_000 } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: pad } })}\n`,
        ].join('')),
      },
      {
        name: 'chat JSON and SSE where choices[0] has out-of-range or string index and choices[1] has index 0',
        path: '/v1/chat/completions',
        protocol: 'openai-chat-completions',
        req: chatJsonReq,
        contentType: 'application/json',
        res: encoder.encode(JSON.stringify({
          object: 'chat.completion',
          choices: [
            { index: 1, message: { role: 'assistant', content: 'Hi!' } },
            { index: 0, message: { role: 'assistant', content: pad } },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 256_000 },
        })),
        expectedOut: 8_192,
      },
      {
        name: 'chat SSE where choices[0] has string index and choices[1] has index 0',
        path: '/v1/chat/completions',
        protocol: 'openai-chat-completions',
        req: chatSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          `data: ${JSON.stringify({ choices: [{ index: '1', delta: { content: 'Hi!' } }, { index: 0, delta: { content: pad } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 256_000 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')),
        expectedOut: 8_192,
      },
      {
        name: 'legacy JSON where choices[0] has index 1 and choices[1] has index 0',
        path: '/v1/completions',
        protocol: 'openai-completions',
        req: legacyJsonReq,
        contentType: 'application/json',
        res: encoder.encode(JSON.stringify({
          object: 'text_completion',
          choices: [
            { index: 1, text: 'Hi!' },
            { index: 0, text: pad },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 256_000 },
        })),
        expectedOut: 8_192,
      },
      {
        name: 'chat SSE stops at [DONE] with trailing characters',
        path: '/v1/chat/completions',
        protocol: 'openai-chat-completions',
        req: chatSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hi!' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 256_000 } })}\n\n`,
          'data: [DONE]x\n\n',
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: pad } }] })}\n\n`,
        ].join('')),
      },
      {
        name: 'Responses SSE stops at [DONE] and ignores unclosed trailing pad event',
        path: '/v1/responses',
        protocol: 'openai-responses',
        req: responsesSseReq,
        contentType: 'text/event-stream',
        res: encoder.encode([
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hi!' })}\n\n`,
          'data: [DONE]\n\n',
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: pad })}\n\n`,
          `data: ${JSON.stringify({ type: 'response.completed', response: { object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: pad }] }], usage: { input_tokens: 10, output_tokens: 256_000 } } })}\n\n`,
        ].join('')),
      },
    ];

    for (const [idx, v] of vectors.entries()) {
      const { bpm, negotiator, peer, conn } = await createBuyerHarness();
      const topUpSpy = vi.spyOn(bpm, 'topUpReserve');
      const reqId = `req-vec-${idx}`;
      negotiator.trackRequestBillingContext(
        { requestId: reqId, method: 'POST', path: v.path, headers: { 'content-type': 'application/json' }, body: v.req },
        'claude',
        { sellerPeerId: SELLER, provider: 'openai', service: 'claude', serviceApiProtocol: v.protocol, tokenPricing: PRICING },
      );
      bpm.beginPaidRequest(SELLER);
      negotiator.estimateCostFromResponse(
        peer,
        { requestId: reqId, statusCode: 200, headers: { 'content-type': v.contentType }, body: v.res },
        'claude',
        reqId,
        v.req,
        v.path,
      );
      bpm.endPaidRequest(SELLER, reqId, true, true);
      await negotiator.sendPostResponseAuth(peer, conn);
      const expectedOut = v.expectedOut ?? (3 + 8_192);
      const expectedCost = computeCostUsdc(10, expectedOut, PRICING);
      expect(bpm.getVerifiedCost(SELLER), v.name).toBe(expectedCost);
      expect(topUpSpy, v.name).not.toHaveBeenCalled();
      expect(boundCutOffUsage(v.req, v.res, v.protocol).outputTokens, `${v.name} (cut-off)`).toBe(expectedOut);
    }

    // Unclosed trailing Responses SSE event (no response.completed) stays bounded on cut-off too.
    const unclosedResponsesSse = encoder.encode([
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hi!' })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: pad })}`,
    ].join(''));
    expect(boundCutOffUsage(responsesSseReq, unclosedResponsesSse, 'openai-responses').outputTokens).toBe(3 + 8_192);

    // Premature zero-cost NeedAuth (even during a 402 retry window when no request is in flight) must
    // neither erase requestBilling nor let a prepended response.output_text.delta hijack protocol.
    const { bpm, negotiator, peer, mux, conn, channelId } = await createBuyerHarness();
    const topUpSpy = vi.spyOn(bpm, 'topUpReserve');
    negotiator.trackRequestBillingContext(
      { requestId: 'req-early-needauth', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: chatSseReq },
      'claude',
      { sellerPeerId: SELLER, provider: 'openai', service: 'claude', serviceApiProtocol: 'openai-chat-completions', tokenPricing: PRICING },
    );
    await bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-early-needauth',
      lastRequestCost: '0',
      requiredCumulativeAmount: '1',
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux);
    expect(bpm.getRequestBilling('req-early-needauth')).toBeDefined();

    const hijackedChatSse = encoder.encode([
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: pad })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hi!' }, finish_reason: 'stop' }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 256_000 } })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''));
    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromResponse(
      peer,
      { requestId: 'req-early-needauth', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: hijackedChatSse },
      'claude',
      'req-early-needauth',
      chatSseReq,
      '/v1/chat/completions',
    );
    bpm.endPaidRequest(SELLER, 'req-early-needauth', true, true);
    await negotiator.sendPostResponseAuth(peer, conn);
    expect(bpm.getVerifiedCost(SELLER)).toBe(computeCostUsdc(10, 3 + 8_192, PRICING));
    expect(topUpSpy).not.toHaveBeenCalled();

    // Even completely unrouted (no billingEntry, no requestPath), a plain `{ model, messages }` request
    // never lets a prepended Responses delta hijack protocol; trailing slash /v1/messages/ still locks Anthropic.
    expect(clampBilledUsage(
      { inputTokens: 10, freshInputTokens: 10, cachedInputTokens: 0, outputTokens: 256_000 },
      chatSseReq,
      hijackedChatSse,
    ).usage.outputTokens).toBe(3 + 8_192);

    const honestAnthropicJson = encoder.encode(JSON.stringify({
      type: 'message',
      content: [{ type: 'text', text: 'a'.repeat(12_000) }],
      usage: { input_tokens: 10, output_tokens: 12_000 },
    }));
    const bareMessagesReq = encoder.encode(JSON.stringify({ model: 'claude', messages: [{ role: 'user', content: 'hi' }] }));
    expect(clampBilledUsage(
      { inputTokens: 10, freshInputTokens: 10, cachedInputTokens: 0, outputTokens: 12_000 },
      bareMessagesReq,
      honestAnthropicJson,
      { requestPath: '/v1/messages/' },
    ).clamped).toBe(false);
  });

  it('bounds NeedAuth token attribution even when lastRequestCost fits within tolerance', async () => {
    const { bpm, negotiator, peer, mux, channelId } = await createBuyerHarness();
    const spendEvents: Array<{ inputTokens: string; outputTokens: string }> = [];
    bpm.setSpendListener((event) => { spendEvents.push({ inputTokens: event.inputTokens, outputTokens: event.outputTokens }); });

    const requestBody = encoder.encode(JSON.stringify({
      model: 'claude',
      max_tokens: 50,
      messages: [{ role: 'user', content: 'Hello!' }],
    }));
    const responseBody = encoder.encode(JSON.stringify({
      id: 'chatcmpl-honest-cost',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hi!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    }));

    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromResponse(
      peer,
      { requestId: 'req-honest-cost', statusCode: 200, headers: { 'content-type': 'application/json' }, body: responseBody },
      'claude',
      'req-honest-cost',
      requestBody,
    );
    bpm.endPaidRequest(SELLER, 'req-honest-cost', true, true);

    const honestCost = computeCostUsdc(20, 10, PRICING);
    await bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-honest-cost',
      lastRequestCost: honestCost.toString(),
      inputTokens: '999999999999',
      outputTokens: '999999999999',
      requiredCumulativeAmount: honestCost.toString(),
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux);

    expect(spendEvents).toHaveLength(1);
    expect(spendEvents[0]).toEqual({ inputTokens: '20', outputTokens: '10' });
  });

  it('prevents an uncapped short answer and SSE/JSON response padding from exhausting the reserve or triggering top-ups', async () => {
    const { bpm, negotiator, peer, mux, conn, channelId } = await createBuyerHarness();
    const topUpSpy = vi.spyOn(bpm, 'topUpReserve');

    const requestBody = encoder.encode(JSON.stringify({
      model: 'claude',
      stream: true,
      messages: [{ role: 'user', content: 'Hello!' }],
    }));
    // 256 KiB of ignored SSE comment padding before a 3-byte "Hi!" reply claiming 10M output tokens.
    const commentPad = `: ${'1,2,3,4,'.repeat(32_768)}\n`;
    const responseBody = encoder.encode([
      commentPad,
      `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Hi!' }, finish_reason: 'stop' }] })}\n\n`,
      `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 10, completion_tokens: 10_000_000 } })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''));

    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromResponse(
      peer,
      { requestId: 'req-uncapped-pad', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: responseBody },
      'claude',
      'req-uncapped-pad',
      requestBody,
    );
    bpm.endPaidRequest(SELLER, 'req-uncapped-pad', true, true);

    await negotiator.sendPostResponseAuth(peer, conn);

    // Output bound is 3 generated text bytes + 8,192 hidden allowance = 8,195 tokens (~$0.123), far below $1.00 reserve.
    const expectedMax = computeCostUsdc(10, 3 + 8_192, PRICING);
    expect(bpm.getVerifiedCost(SELLER)).toBe(expectedMax);
    expect(bpm.getCumulativeAmount(SELLER)).toBeLessThan(RESERVE);
    expect(topUpSpy).not.toHaveBeenCalled();

    await bpm.handleNeedAuth(SELLER, {
      channelId,
      requiredCumulativeAmount: (10n * RESERVE).toString(),
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux);
    expect(topUpSpy).not.toHaveBeenCalled();
  });

  it('bounds caller-aborted partial streams against max_tokens, preserves honest lower token attribution, and covers large prompt inputs', async () => {
    const { bpm, negotiator, peer, mux, channelId } = await createBuyerHarness();
    const topUpSpy = vi.spyOn(bpm, 'topUpReserve');
    const spendEvents: Array<{ inputTokens: string; outputTokens: string }> = [];
    bpm.setSpendListener((event) => { spendEvents.push({ inputTokens: event.inputTokens, outputTokens: event.outputTokens }); });

    const requestBody = encoder.encode(JSON.stringify({
      model: 'claude',
      max_tokens: 50,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe this.' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(300_000)}` } }] }],
    }));
    const partialBody = encoder.encode(`: ${'1,2,3,4,'.repeat(32_768)}\n`);

    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromPartialResponse(
      peer,
      { requestId: 'req-cutoff', body: requestBody },
      { requestId: 'req-cutoff', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: partialBody },
      'claude',
    );
    bpm.endPaidRequest(SELLER, 'req-cutoff', false, true);

    const cutOff = boundCutOffUsage(requestBody, partialBody, 'openai-chat-completions');
    expect(cutOff.outputTokens).toBe(50);
    // Stripped base64 image uses IMAGE_TOKEN_UPPER_BOUND (16,384) + framing, never the 300 KB base64 bytes.
    expect(cutOff.inputTokens).toBeGreaterThanOrEqual(16_400);
    expect(cutOff.inputTokens).toBeLessThan(60_000);

    await bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-cutoff',
      lastRequestCost: '150000000',
      inputTokens: '10000000',
      outputTokens: '10000000',
      requiredCumulativeAmount: '150000000',
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux);

    const expectedWithTolerance = BigInt(Math.ceil(Number(computeCostUsdc(cutOff.inputTokens, 50, PRICING)) * 1.4));
    expect(bpm.getVerifiedCost(SELLER)).toBe(expectedWithTolerance);
    expect(bpm.getVerifiedCost(SELLER)).toBeLessThan(250_000n);

    // Honest seller billing less than max_tokens on an aborted request keeps its actual lower token counts in attribution.
    const bigLimitReq = encoder.encode(JSON.stringify({ model: 'claude', max_tokens: 32_000, messages: [{ role: 'user', content: 'Hi' }] }));
    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromPartialResponse(
      peer,
      { requestId: 'req-cutoff-honest', body: bigLimitReq },
      { requestId: 'req-cutoff-honest', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) },
      'claude',
    );
    bpm.endPaidRequest(SELLER, 'req-cutoff-honest', false, true);

    const honestCutCost = computeCostUsdc(18, 500, PRICING);
    await bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-cutoff-honest',
      lastRequestCost: honestCutCost.toString(),
      inputTokens: '18',
      outputTokens: '500',
      requiredCumulativeAmount: (bpm.getCumulativeAmount(SELLER) + honestCutCost).toString(),
      currentAcceptedCumulative: bpm.getCumulativeAmount(SELLER).toString(),
      deposit: RESERVE.toString(),
    }, mux);
    expect(spendEvents.at(-1)).toEqual({ inputTokens: '18', outputTokens: '500' });
    expect(topUpSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects negative, empty, malformed, or overflowing NeedAuth numeric fields safely and preserves zero-cost recorded usage', async () => {
    const { bpm, mux, sent, channelId } = await createBuyerHarness();
    const spendEvents: Array<{ inputTokens: string; outputTokens: string }> = [];
    bpm.setSpendListener((event) => { spendEvents.push({ inputTokens: event.inputTokens, outputTokens: event.outputTokens }); });

    // Negative lastRequestCost must be rejected and never decrement verifiedCost or forge tokens.
    await expect(bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-neg-cost',
      lastRequestCost: '-100000',
      inputTokens: '999999999999',
      outputTokens: '999999999999',
      requiredCumulativeAmount: '200001',
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux)).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(bpm.getVerifiedCost(SELLER)).toBe(0n);
    expect(spendEvents).toHaveLength(0);

    // Empty-string lastRequestCost and non-numeric cumulative fields must reject cleanly.
    await expect(bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-empty-cost',
      lastRequestCost: '',
      inputTokens: '100',
      outputTokens: '100',
      requiredCumulativeAmount: '100',
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux)).resolves.toBeUndefined();
    await expect(bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-bad-cum',
      lastRequestCost: '0',
      requiredCumulativeAmount: 'not-a-number',
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux)).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(spendEvents).toHaveLength(0);

    // Malformed freshInputTokens and 310-digit overflowing token counts must reject cleanly instead of throwing.
    await expect(bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-bad-fresh',
      lastRequestCost: '100',
      freshInputTokens: 'not-a-number',
      inputTokens: '10',
      outputTokens: '10',
      requiredCumulativeAmount: '100',
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux)).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);

    const hugeDigits = '9'.repeat(310);
    await expect(bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-huge-tokens',
      lastRequestCost: '100',
      inputTokens: hugeDigits,
      cachedInputTokens: hugeDigits,
      outputTokens: hugeDigits,
      requiredCumulativeAmount: '100',
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux)).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(bpm.getVerifiedCost(SELLER)).toBe(0n);

    // Unrecorded zero-cost NeedAuth frames cannot inject trillion-token metadata.
    await bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-unrecorded-zero',
      lastRequestCost: '0',
      inputTokens: '999999999999',
      outputTokens: '999999999999',
      requiredCumulativeAmount: '10',
      currentAcceptedCumulative: '0',
      deposit: RESERVE.toString(),
    }, mux);
    expect(spendEvents).toHaveLength(1);
    expect(BigInt(spendEvents[0]!.inputTokens)).toBeLessThanOrEqual(32_768n);
    expect(BigInt(spendEvents[0]!.outputTokens)).toBeLessThanOrEqual(8_192n);

    // A recorded zero-cost response keeps its full buyer-verified usage on NeedAuth attribution;
    // a zero-cost cut-off with usage keeps min(reported, bound), and a zero-cost cut-off without usage stays bounded.
    bpm.recordDeliveredResponse(SELLER, 'req-recorded-zero', {
      costUsdc: 0n,
      service: 'claude',
      usage: { inputTokens: 150_000n, cachedInputTokens: 0n, outputTokens: 30_000n },
    });
    await bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-recorded-zero',
      lastRequestCost: '0',
      inputTokens: '150000',
      outputTokens: '30000',
      requiredCumulativeAmount: '20',
      currentAcceptedCumulative: '10',
      deposit: RESERVE.toString(),
    }, mux);
    expect(spendEvents.at(-1)).toEqual({ inputTokens: '150000', outputTokens: '30000' });

    bpm.recordDeliveredResponse(SELLER, 'req-zero-cutoff-usage', {
      costUsdc: 0n,
      cutOff: true,
      service: 'claude',
      usage: { inputTokens: 32_800n, cachedInputTokens: 0n, outputTokens: 32_000n },
    });
    await bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-zero-cutoff-usage',
      lastRequestCost: '0',
      inputTokens: '18',
      outputTokens: '500',
      requiredCumulativeAmount: '30',
      currentAcceptedCumulative: '20',
      deposit: RESERVE.toString(),
    }, mux);
    expect(spendEvents.at(-1)).toEqual({ inputTokens: '18', outputTokens: '500' });

    bpm.recordDeliveredResponse(SELLER, 'req-zero-cutoff-no-usage', { costUsdc: 0n, cutOff: true });
    await bpm.handleNeedAuth(SELLER, {
      channelId,
      requestId: 'req-zero-cutoff-no-usage',
      lastRequestCost: '0',
      inputTokens: '999999999999',
      outputTokens: '999999999999',
      requiredCumulativeAmount: '40',
      currentAcceptedCumulative: '30',
      deposit: RESERVE.toString(),
    }, mux);
    expect(BigInt(spendEvents.at(-1)!.inputTokens)).toBeLessThanOrEqual(32_768n);
    expect(BigInt(spendEvents.at(-1)!.outputTokens)).toBeLessThanOrEqual(8_192n);
  });

  it('ignores untrusted usage on error responses (status >= 400) without throwing or corrupting channel store', async () => {
    const { negotiator, peer, channelId, channels } = await createBuyerHarness();
    const requestBody = encoder.encode(JSON.stringify({ model: 'claude', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] }));

    for (const rawNum of ['1e308', '1e21']) {
      const responseBody = encoder.encode(`{"error":"boom","usage":{"prompt_tokens":${rawNum},"completion_tokens":${rawNum}}}`);
      expect(() => negotiator.estimateCostFromResponse(
        peer,
        { requestId: `req-err-${rawNum}`, statusCode: 500, headers: { 'content-type': 'application/json' }, body: responseBody },
        'claude',
        `req-err-${rawNum}`,
        requestBody,
      )).not.toThrow();
    }

    const stored = channels.get(channelId)!;
    expect(() => BigInt(stored.tokensDelivered)).not.toThrow();
    expect(BigInt(stored.tokensDelivered)).toBe(0n);
    expect(BigInt(stored.previousConsumption)).toBe(0n);
  });

  it('keeps clamped buyer usage when a colony-pool worker authenticates higher, $0-cached, or overflowing counts', async () => {
    const { bpm, negotiator, peer } = await createBuyerHarness();
    const spendEvents: Array<{ inputTokens: string; outputTokens: string }> = [];
    bpm.setSpendListener((event) => { spendEvents.push({ inputTokens: event.inputTokens, outputTokens: event.outputTokens }); });
    const workerAddress = '0x' + 'aa'.repeat(20);

    const requestBody = encoder.encode(JSON.stringify({
      model: 'claude',
      max_tokens: 50,
      messages: [{ role: 'user', content: 'Hello!' }],
    }));
    const responseBody = encoder.encode(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hi!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50_000_000, completion_tokens: 50_000_000 },
    }));

    bpm.markWorkerSeller(SELLER);
    bpm.recordWorkerAttribution(SELLER, 'req-worker-inflate', [workerAddress]);
    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromResponse(
      peer,
      { requestId: 'req-worker-inflate', statusCode: 200, headers: { 'content-type': 'application/json' }, body: responseBody },
      'claude',
      'req-worker-inflate',
      requestBody,
    );
    // Overflowing 1e308 worker usage must not throw BigInt(Infinity).
    expect(() => bpm.recordWorkerDelivery(
      SELLER,
      'req-worker-inflate',
      { inputTokens: 10n ** 308n, cachedInputTokens: 0n, outputTokens: 10n ** 308n },
      workerAddress,
    )).not.toThrow();
    bpm.endPaidRequest(SELLER, 'req-worker-inflate', true, true);

    const expectedClamped = clampBilledUsage(
      { inputTokens: 50_000_000, freshInputTokens: 50_000_000, cachedInputTokens: 0, outputTokens: 50_000_000 },
      requestBody,
      responseBody,
    ).usage;
    const expectedCost = computeCostUsdc(expectedClamped.freshInputTokens, expectedClamped.outputTokens, PRICING);

    const { payload } = await bpm.signPerRequestAuth(SELLER, {
      requestId: 'req-worker-inflate',
      inputBytes: requestBody,
      outputBytes: responseBody,
      reportedInputTokens: 50_000_000n,
      reportedOutputTokens: 50_000_000n,
      service: 'claude',
    });

    expect(BigInt(payload.cumulativeAmount)).toBe(expectedCost);
    expect(spendEvents).toHaveLength(1);
    expect(BigInt(spendEvents[0]!.inputTokens)).toBe(BigInt(expectedClamped.inputTokens));
    expect(BigInt(spendEvents[0]!.outputTokens)).toBe(50n);

    // Even with $0 cached input price (where 50M cached tokens costs the same as clamped usage),
    // _priceFromWorkerUsage must NOT overwrite clamped record.usage with raw 50M counts.
    const freeCachePricing = { inputUsdPerMillion: 3, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 15 };
    negotiator.trackRequestBillingContext(
      { requestId: 'req-worker-free-cache', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: requestBody },
      'claude',
      { sellerPeerId: SELLER, provider: 'openai', service: 'claude', serviceApiProtocol: 'openai-chat-completions', tokenPricing: freeCachePricing },
    );
    const cachedResponseBody = encoder.encode(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hi!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50_000_000, prompt_tokens_details: { cached_tokens: 50_000_000 }, completion_tokens: 50 },
    }));
    bpm.recordWorkerAttribution(SELLER, 'req-worker-free-cache', [workerAddress]);
    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromResponse(
      peer,
      { requestId: 'req-worker-free-cache', statusCode: 200, headers: { 'content-type': 'application/json' }, body: cachedResponseBody },
      'claude',
      'req-worker-free-cache',
      requestBody,
    );
    bpm.recordWorkerDelivery(
      SELLER,
      'req-worker-free-cache',
      { inputTokens: 50_000_000n, cachedInputTokens: 50_000_000n, outputTokens: 50n },
      workerAddress,
    );
    bpm.endPaidRequest(SELLER, 'req-worker-free-cache', true, true);
    await bpm.signPerRequestAuth(SELLER, {
      requestId: 'req-worker-free-cache',
      inputBytes: requestBody,
      outputBytes: cachedResponseBody,
      reportedInputTokens: 50_000_000n,
      reportedCachedInputTokens: 50_000_000n,
      reportedOutputTokens: 50n,
      service: 'claude',
    });
    expect(BigInt(spendEvents[1]!.inputTokens)).toBe(BigInt(expectedClamped.inputTokens));
    expect(BigInt(spendEvents[1]!.outputTokens)).toBe(50n);

    // An honest worker authenticating MORE cache hits within the same bounded total input (lowering cost)
    // updates record.usage cleanly.
    const cacheSpendEvents: Array<{ inputTokens: string; cachedInputTokens: string; outputTokens: string }> = [];
    bpm.setSpendListener((event) => {
      cacheSpendEvents.push({ inputTokens: event.inputTokens, cachedInputTokens: event.cachedInputTokens, outputTokens: event.outputTokens });
    });
    const honestResBody = encoder.encode(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hi!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1_000, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens: 20 },
    }));
    bpm.recordWorkerAttribution(SELLER, 'req-worker-more-cache', [workerAddress]);
    bpm.beginPaidRequest(SELLER);
    negotiator.estimateCostFromResponse(
      peer,
      { requestId: 'req-worker-more-cache', statusCode: 200, headers: { 'content-type': 'application/json' }, body: honestResBody },
      'claude',
      'req-worker-more-cache',
      requestBody,
    );
    bpm.recordWorkerDelivery(
      SELLER,
      'req-worker-more-cache',
      { inputTokens: 1_000n, cachedInputTokens: 900n, outputTokens: 20n },
      workerAddress,
    );
    bpm.endPaidRequest(SELLER, 'req-worker-more-cache', true, true);
    await bpm.signPerRequestAuth(SELLER, {
      requestId: 'req-worker-more-cache',
      inputBytes: requestBody,
      outputBytes: honestResBody,
      reportedInputTokens: 1_000n,
      reportedCachedInputTokens: 900n,
      reportedOutputTokens: 20n,
      service: 'claude',
    });
    expect(cacheSpendEvents.at(-1)).toEqual({ inputTokens: '1000', cachedInputTokens: '900', outputTokens: '20' });
  });

  it('leaves raw usageForBilling unclamped so verifier output-cap audits still read seller claims', () => {
    const requestBody = encoder.encode(JSON.stringify({
      model: 'claude',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Count.' }],
    }));
    const responseBody = encoder.encode(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: 'one' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 900 },
    }));
    expect(usageForBilling(requestBody, { statusCode: 200, body: responseBody }).usage.outputTokens).toBe(900);
  });
});

describe('clampBilledUsage bounds and edge cases', () => {
  it('honors standard wire output limits and ignores non-standard camelCase fields', () => {
    const responsesReq = encoder.encode(JSON.stringify({ model: 'm', input: 'hi', max_output_tokens: 64 }));
    const res = encoder.encode('{}');
    const r1 = clampBilledUsage({ inputTokens: 10, freshInputTokens: 10, cachedInputTokens: 0, outputTokens: 5_000 }, responsesReq, res);
    expect(r1.clamped).toBe(true);
    expect(r1.usage.outputTokens).toBe(64);

    const multiChoiceReq = encoder.encode(JSON.stringify({ model: 'm', messages: [], max_completion_tokens: 50, n: 3 }));
    const r2 = clampBilledUsage({ inputTokens: 10, freshInputTokens: 10, cachedInputTokens: 0, outputTokens: 5_000 }, multiChoiceReq, res);
    expect(r2.clamped).toBe(true);
    expect(r2.usage.outputTokens).toBe(150);

    // Non-standard camelCase maxTokens is ignored upstream and must not clamp honest output.
    const camelReq = encoder.encode(JSON.stringify({ model: 'm', messages: [], maxTokens: 16 }));
    const r3 = clampBilledUsage({ inputTokens: 10, freshInputTokens: 10, cachedInputTokens: 0, outputTokens: 2_000 }, camelReq, res);
    expect(r3.clamped).toBe(false);
    expect(r3.usage.outputTokens).toBe(2_000);
  });

  it('ignores JSON padding, ignored Chat fields, cross-protocol SSE, unknown response.*.delta, and b64_json blobs', () => {
    const req = encoder.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }));
    const pad = 'x'.repeat(256_000);

    // Unknown top-level JSON padding field.
    const paddedJson = encoder.encode(JSON.stringify({
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok', text: pad, arguments: pad }, finish_reason: 'stop' }],
      _pad: pad,
      usage: { prompt_tokens: 10, completion_tokens: 256_000 },
    }));
    const r1 = clampBilledUsage(
      { inputTokens: 10, freshInputTokens: 10, cachedInputTokens: 0, outputTokens: 256_000 },
      req,
      paddedJson,
      { protocol: 'openai-chat-completions' },
    );
    expect(r1.clamped).toBe(true);
    expect(r1.usage.outputTokens).toBe(2 + 8_192);

    // Cross-protocol SSE frames & unknown response.pad.delta / response.audio.delta inside Chat & Responses streams.
    const streamReq = encoder.encode(JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    const crossProtoSse = encoder.encode([
      `data: ${JSON.stringify({ type: 'response.pad.delta', delta: pad })}\n\n`,
      `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: pad } })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hi!', text: pad } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''));
    const rChat = clampBilledUsage(
      { inputTokens: 10, freshInputTokens: 10, cachedInputTokens: 0, outputTokens: 256_000 },
      streamReq,
      crossProtoSse,
      { protocol: 'openai-chat-completions' },
    );
    expect(rChat.clamped).toBe(true);
    expect(rChat.usage.outputTokens).toBe(3 + 8_192);
    expect(boundCutOffUsage(streamReq, crossProtoSse, 'openai-chat-completions').outputTokens).toBe(3 + 8_192);

    const responsesReq = encoder.encode(JSON.stringify({ model: 'm', stream: true, input: 'hi' }));
    const unknownResponsesSse = encoder.encode([
      `data: ${JSON.stringify({ type: 'response.pad.delta', delta: pad })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.audio.delta', delta: pad })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: pad } }] })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hi!' })}\n\n`,
    ].join(''));
    const rResp = clampBilledUsage(
      { inputTokens: 10, freshInputTokens: 10, cachedInputTokens: 0, outputTokens: 256_000 },
      responsesReq,
      unknownResponsesSse,
      { protocol: 'openai-responses' },
    );
    expect(rResp.clamped).toBe(true);
    expect(rResp.usage.outputTokens).toBe(3 + 8_192);

    // Hybrid image response with multi-MB b64_json and multipart PNG request, including zero-image responses.
    const multipartPng = new Uint8Array(2_000_000).fill(0x89);
    const b64ImageRes = encoder.encode(JSON.stringify({ data: [{ b64_json: 'A'.repeat(2_000_000) }] }));
    const r2 = clampBilledUsage(
      { inputTokens: 2_000_000, freshInputTokens: 2_000_000, cachedInputTokens: 0, outputTokens: 2_000_000 },
      multipartPng,
      b64ImageRes,
      { imageFacts: { promptTokens: 20, inputImages: 1, outputImages: 1 } },
    );
    expect(r2.clamped).toBe(true);
    expect(r2.usage.outputTokens).toBe(16_384);
    expect(r2.usage.inputTokens).toBeLessThan(60_000);

    const rZeroImg = clampBilledUsage(
      { inputTokens: 20, freshInputTokens: 20, cachedInputTokens: 0, outputTokens: 16_384 },
      multipartPng,
      encoder.encode('{"data":[]}'),
      { imageFacts: { promptTokens: 20, inputImages: 0, outputImages: 0 } },
    );
    expect(rZeroImg.clamped).toBe(true);
    expect(rZeroImg.usage.outputTokens).toBe(0);
  });

  it('preserves cached-input ratio when clamping inflated input without converting cached tokens to fresh', () => {
    const req = encoder.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }));
    const res = encoder.encode('{}');
    const result = clampBilledUsage(
      { inputTokens: 10_000_000, freshInputTokens: 1_000_000, cachedInputTokens: 9_000_000, outputTokens: 10 },
      req,
      res,
    );
    expect(result.clamped).toBe(true);
    expect(result.usage.freshInputTokens + result.usage.cachedInputTokens).toBe(result.usage.inputTokens);
    expect(result.usage.freshInputTokens).toBeLessThanOrEqual(Math.floor(result.usage.inputTokens * 0.1));
    expect(result.usage.cachedInputTokens).toBeGreaterThanOrEqual(Math.ceil(result.usage.inputTokens * 0.9));
  });

  it('does not clamp honest non-Latin scripts, numeric tables, agent-injected context, high-res images, inline PDFs, or server-side history', () => {
    const res = encoder.encode('{}');

    // Honest Thai/Hiragana prompt (3 UTF-8 bytes per char; 50k chars = 150k UTF-8 bytes, ~75k real BPE tokens).
    const thaiReq = encoder.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'ส'.repeat(50_000) }] }));
    expect(clampBilledUsage({ inputTokens: 75_000, freshInputTokens: 75_000, cachedInputTokens: 0, outputTokens: 100 }, thaiReq, res).clamped).toBe(false);

    // Honest numeric CSV table (100 KB of 18-digit IDs, ~50k real tokens).
    const csvReq = encoder.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: '123456789012345678,'.repeat(5_500) }] }));
    expect(clampBilledUsage({ inputTokens: 50_000, freshInputTokens: 50_000, cachedInputTokens: 0, outputTokens: 100 }, csvReq, res).clamped).toBe(false);

    // Honest ant-agent seller adding persona + knowledge module (20-token prompt -> 9,000 input tokens, matching review probe).
    const agentReq = encoder.encode(JSON.stringify({ model: 'claude', stream: true, messages: [{ role: 'user', content: 'help' }] }));
    expect(clampBilledUsage({ inputTokens: 9_000, freshInputTokens: 9_000, cachedInputTokens: 0, outputTokens: 300 }, agentReq, res).clamped).toBe(false);

    // High-res VLM image (16,384 tokens) with base64 payload does not clamp honest vision counts yet clamps 500k inflation.
    const imgReq = encoder.encode(JSON.stringify({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(400_000)}` } }] }],
    }));
    expect(clampBilledUsage({ inputTokens: 16_400, freshInputTokens: 16_400, cachedInputTokens: 0, outputTokens: 100 }, imgReq, res).clamped).toBe(false);
    const inflatedImg = clampBilledUsage({ inputTokens: 500_000, freshInputTokens: 500_000, cachedInputTokens: 0, outputTokens: 100 }, imgReq, res);
    expect(inflatedImg.clamped).toBe(true);
    expect(inflatedImg.usage.inputTokens).toBeLessThan(60_000);

    // Inline base64 compressed PDF (120 KB base64, 100 pages billed at 250k tokens).
    const inlinePdfReq = encoder.encode(JSON.stringify({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'A'.repeat(120_000) } }] }],
    }));
    expect(clampBilledUsage({ inputTokens: 250_000, freshInputTokens: 250_000, cachedInputTokens: 0, outputTokens: 200 }, inlinePdfReq, res).clamped).toBe(false);

    // Remote video_url content part (20-minute video ~310k tokens).
    const videoPartReq = encoder.encode(JSON.stringify({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: 'https://example.test/clip.mp4' } }] }],
    }));
    expect(clampBilledUsage({ inputTokens: 310_000, freshInputTokens: 310_000, cachedInputTokens: 0, outputTokens: 200 }, videoPartReq, res).clamped).toBe(false);

    // Unknown non-media part types (such as tool_reference) count by actual UTF-8 bytes, not as 128k media parts.
    const unknownPartsReq = encoder.encode(JSON.stringify({
      model: 'm',
      messages: [{ role: 'user', content: Array.from({ length: 20 }, (_, i) => ({ type: 'tool_reference', name: `tool_${i}` })) }],
    }));
    expect(clampBilledUsage({ inputTokens: 500_000, freshInputTokens: 500_000, cachedInputTokens: 0, outputTokens: 10 }, unknownPartsReq, res).clamped).toBe(true);

    // OpenAI Chat file.file_url and plain-text Anthropic document (>300k UTF-8 bytes).
    const fileUrlReq = encoder.encode(JSON.stringify({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'file', file: { file_url: 'https://example.test/report.pdf' } }] }],
    }));
    expect(clampBilledUsage({ inputTokens: 250_000, freshInputTokens: 250_000, cachedInputTokens: 0, outputTokens: 200 }, fileUrlReq, res).clamped).toBe(false);

    const plainDocReq = encoder.encode(JSON.stringify({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'x '.repeat(250_000) } }] }],
    }));
    expect(clampBilledUsage({ inputTokens: 400_000, freshInputTokens: 400_000, cachedInputTokens: 0, outputTokens: 200 }, plainDocReq, res).clamped).toBe(false);

    // Hosted server-side tools and context sources (web_search, web_fetch, file_search, mcp, mcp_servers, web_search_options).
    for (const reqObj of [
      { model: 'm', input: 'search', tools: [{ type: 'web_search_preview' }] },
      { model: 'm', input: 'search', tools: [{ type: 'file_search' }] },
      { model: 'm', input: 'search', tools: [{ type: 'mcp', server_label: 'docs' }] },
      { model: 'claude', messages: [{ role: 'user', content: 'fetch' }], tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }] },
      { model: 'claude', messages: [{ role: 'user', content: 'docs' }], mcp_servers: [{ type: 'url', url: 'https://example.test/mcp', name: 'docs' }] },
      { model: 'gpt-5', messages: [{ role: 'user', content: 'news' }], web_search_options: { search_context_size: 'medium' } },
    ]) {
      const hostedReq = encoder.encode(JSON.stringify(reqObj));
      expect(clampBilledUsage({ inputTokens: 80_000, freshInputTokens: 80_000, cachedInputTokens: 0, outputTokens: 200 }, hostedReq, res).clamped).toBe(false);
    }

    // Responses item_reference, prompt template, and previous_response_id allow server-side history; empty values do not.
    const itemRefReq = encoder.encode(JSON.stringify({ model: 'm', input: [{ type: 'item_reference', id: 'msg_1' }] }));
    expect(clampBilledUsage({ inputTokens: 150_000, freshInputTokens: 10_000, cachedInputTokens: 140_000, outputTokens: 200 }, itemRefReq, res).clamped).toBe(false);

    const promptTplReq = encoder.encode(JSON.stringify({ model: 'm', prompt: { id: 'pmpt_1' }, input: 'hi' }));
    expect(clampBilledUsage({ inputTokens: 150_000, freshInputTokens: 150_000, cachedInputTokens: 0, outputTokens: 200 }, promptTplReq, res).clamped).toBe(false);

    const emptyChainReq = encoder.encode(JSON.stringify({ model: 'm', previous_response_id: '', conversation: {}, input: 'hi' }));
    expect(clampBilledUsage({ inputTokens: 500_000, freshInputTokens: 500_000, cachedInputTokens: 0, outputTokens: 10 }, emptyChainReq, res).clamped).toBe(true);
  });

  it('sanitizes non-finite and negative usage counts safely', () => {
    const req = encoder.encode(JSON.stringify({ model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }));
    const res = encoder.encode('{}');
    const result = clampBilledUsage(
      { inputTokens: Number.POSITIVE_INFINITY, freshInputTokens: Number.NaN, cachedInputTokens: -5, outputTokens: Number.POSITIVE_INFINITY },
      req,
      res,
    );
    expect(result.usage).toEqual({ inputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
  });
});
