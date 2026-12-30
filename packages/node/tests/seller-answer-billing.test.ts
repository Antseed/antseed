import { describe, expect, it, vi } from 'vitest';
import { failedStreamOwesNothing, PROVIDER_FAILURE_MESSAGE, usageForBilling } from '@antseed/buyer-core';
import { computeCostUsdc, estimateTokensFromBytes, estimateTokensFromBytesSampled, estimateTokensFromText } from '../src/payments/pricing.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import { servePaid, type PaidRequest } from './helpers/paid-seller.js';

const encoder = new TextEncoder();
/** $1 per million tokens: N tokens price to exactly N base units. */
const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
const REQUEST_BODY = encoder.encode(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'Tell me about seeds.' }], stream: true }));
const REQUEST_TOKENS = estimateTokensFromBytesSampled(REQUEST_BODY);

/** One SSE event of an OpenAI chat stream. */
const chunk = (fields: Record<string, unknown>): string => `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'test-model', ...fields })}\n\n`;
const textDelta = (content: string): string => chunk({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const DONE = 'data: [DONE]\n\n';

/** A provider that streams `events`, as a relay does. */
function streamingProvider(events: string[], pricing = PRICE, firstFrame = ''): Provider {
  return {
    name: 'p',
    services: ['test-model'],
    pricing: { defaults: pricing },
    maxConcurrency: 1,
    handleRequest: vi.fn(),
    handleRequestStream: vi.fn(async (request: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
      const headers = { 'content-type': 'text/event-stream' };
      callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers, body: encoder.encode(firstFrame) });
      for (const event of events) callbacks.onResponseChunk({ requestId: request.requestId, data: encoder.encode(event), done: false });
      callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
      return { requestId: request.requestId, statusCode: 200, headers, body: encoder.encode(events.join('')) };
    }),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

/** A provider that answers in one piece. */
function plainProvider(statusCode: number, body: unknown, pricing = PRICE): Provider {
  return {
    name: 'p',
    services: ['test-model'],
    pricing: { defaults: pricing },
    maxConcurrency: 1,
    handleRequest: vi.fn(async (request: SerializedHttpRequest) => ({
      requestId: request.requestId, statusCode, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)),
    })),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

/** Serves one request on a paid channel, the chat request above unless another body is given. */
const serve = (provider: Provider, request: Partial<PaidRequest> = {}) => servePaid(provider, { body: REQUEST_BODY, ...request });

describe('seller billing of an answer without a usage report', () => {
  it('charges a streamed chat answer an estimate from its prompt and its text, not its framing', async () => {
    const text = 'Seeds store a young plant and the food it needs to start growing, for a season or for centuries.';
    const words = text.split(/(?<= )/);
    const { spent, needAuth } = await serve(streamingProvider([...words.map(textDelta), chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }), DONE]));

    const outputTokens = estimateTokensFromText(text);
    expect(needAuth).toMatchObject({
      inputTokens: String(REQUEST_TOKENS),
      freshInputTokens: String(REQUEST_TOKENS),
      cachedInputTokens: '0',
      outputTokens: String(outputTokens),
      lastRequestCost: String(REQUEST_TOKENS + outputTokens),
    });
    expect(spent).toBe(BigInt(REQUEST_TOKENS + outputTokens));
  });

  it('counts every byte of a large prompt, whatever sits where a sampled count would look', async () => {
    // A 1 MiB request whose text is blank exactly at the windows a sampled count reads.
    const prefix = '{"model":"test-model","messages":[{"role":"user","content":"';
    const suffix = '"}],"stream":true}';
    const total = 1 << 20;
    const chars = Array.from({ length: total - prefix.length - suffix.length }, (_, i) => 'seed '[i % 5]!);
    const stride = Math.floor((total - 8192) / 7);
    for (let window = 0; window < 8; window++) {
      for (let at = window * stride; at < window * stride + 8192; at++) {
        const index = at - prefix.length;
        if (index >= 0 && index < chars.length) chars[index] = ' ';
      }
    }
    const body = encoder.encode(`${prefix}${chars.join('')}${suffix}`);
    const full = estimateTokensFromBytes(body);
    expect(estimateTokensFromBytesSampled(body), 'the layout defeats a sampled count').toBeLessThan(full / 10);
    const { needAuth } = await serve(plainProvider(200, { id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Seeds.' }, finish_reason: 'stop' }] }), { body });
    expect(needAuth?.inputTokens).toBe(String(full));
  });

  it('counts reasoning and tool arguments as generated output', async () => {
    const events = [
      chunk({ choices: [{ index: 0, delta: { reasoning_content: 'The user wants a call. ' }, finish_reason: null }] }),
      chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"seed":' } }] }, finish_reason: null }] }),
      chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"oak"}' } }] }, finish_reason: null }] }),
      DONE,
    ];
    const { needAuth } = await serve(streamingProvider(events));
    expect(needAuth?.outputTokens).toBe(String(estimateTokensFromText('The user wants a call. lookup{"seed":"oak"}')));
  });

  it('charges a chat answer sent in one piece that reports no usage', async () => {
    const text = 'Seeds store a young plant.';
    const { needAuth } = await serve(plainProvider(200, { id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
    expect(needAuth).toMatchObject({ inputTokens: String(REQUEST_TOKENS), outputTokens: String(estimateTokensFromText(text)) });
  });

  it('estimates the prompt whatever content type the request declares', async () => {
    const text = 'Seeds store a young plant.';
    const { needAuth } = await serve(
      plainProvider(200, { choices: [{ index: 0, message: { role: 'assistant', content: text } }] }),
      { contentType: 'text/plain' },
    );
    expect(needAuth).toMatchObject({ inputTokens: String(REQUEST_TOKENS), outputTokens: String(estimateTokensFromText(text)) });
  });

  describe('attachments in the prompt', () => {
    const answer = { choices: [{ index: 0, message: { role: 'assistant', content: 'A seed.' } }] };
    const requestWith = (parts: Array<Record<string, unknown>>) => encoder.encode(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, ...parts] }] }));
    const large = 'A'.repeat(1_000_000);

    it.each([
      ['an inline image', { type: 'image_url', image_url: { url: `data:image/png;base64,${large}` } }],
      ['a linked image', { type: 'image_url', image_url: { url: 'https://example.com/seed.png' } }],
      ['inline audio', { type: 'input_audio', input_audio: { data: large, format: 'wav' } }],
      ['a file', { type: 'file', file: { file_data: `data:application/pdf;base64,${large}`, filename: 'seed.pdf' } }],
      ['an Anthropic image', { type: 'image', source: { type: 'base64', media_type: 'image/png', data: large } }],
      ['an Anthropic document', { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: large } }],
      ['a Responses image', { type: 'input_image', image_url: `data:image/png;base64,${large}` }],
      ['a Responses file', { type: 'input_file', file_data: `data:application/pdf;base64,${large}`, filename: 'seed.pdf' }],
    ])('counts %s as a flat allowance, not by its size', async (_shape, part) => {
      const { needAuth } = await serve(plainProvider(200, answer), { body: requestWith([part]) });
      const text = estimateTokensFromBytesSampled(requestWith([{ type: part.type }]));
      expect(needAuth?.inputTokens).toBe(String(text + 1290));
    });

    it('counts each attachment', async () => {
      const image = { type: 'image_url', image_url: { url: 'https://example.com/seed.png' } };
      const { needAuth } = await serve(plainProvider(200, answer), { body: requestWith([image, image, image]) });
      const text = estimateTokensFromBytesSampled(requestWith([{ type: 'image_url' }, { type: 'image_url' }, { type: 'image_url' }]));
      expect(needAuth?.inputTokens).toBe(String(text + 3 * 1290));
    });
  });

  it('counts a tool schema property named like an attachment as text', async () => {
    const body = encoder.encode(JSON.stringify({ model: 'test-model', messages: [], tools: [{ type: 'function', function: { name: 'read', parameters: { properties: { file: { type: 'string' } } } } }] }));
    const { needAuth } = await serve(plainProvider(200, { choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] }), { body });
    expect(needAuth?.inputTokens).toBe(String(estimateTokensFromBytesSampled(body)));
  });

  it('counts only what the model wrote, not metadata beside it', async () => {
    const { needAuth } = await serve(streamingProvider([
      chunk({ choices: [{ index: 0, delta: { content: 'Seeds.', reasoning_details: [{ type: 'reasoning.encrypted', data: 'x'.repeat(4_000), signature: 'y'.repeat(4_000) }], annotations: [{ url: 'https://example.com/a-very-long-link' }] }, logprobs: { content: [{ token: 'Seeds' }] }, finish_reason: 'stop' }] }),
      DONE,
    ]));
    expect(needAuth?.outputTokens).toBe(String(estimateTokensFromText('Seeds.')));
  });

  it('treats a usage report of all zeros as no report', async () => {
    const text = 'Seeds store a young plant.';
    const { needAuth } = await serve(streamingProvider([textDelta(text), chunk({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }), DONE]));
    expect(needAuth).toMatchObject({ inputTokens: String(REQUEST_TOKENS), outputTokens: String(estimateTokensFromText(text)) });
  });

  it('charges a legacy completion that reports no usage', async () => {
    const text = 'Seeds store a young plant.';
    const body = encoder.encode(JSON.stringify({ model: 'test-model', prompt: 'Tell me about seeds, at some length, please.' }));
    const { needAuth, spent } = await serve(plainProvider(200, { id: 'x', object: 'text_completion', choices: [{ index: 0, text, finish_reason: 'stop' }] }), { path: '/v1/completions', body });
    const [inputTokens, outputTokens] = [estimateTokensFromBytesSampled(body), estimateTokensFromText(text)];
    expect(needAuth).toMatchObject({ inputTokens: String(inputTokens), outputTokens: String(outputTokens) });
    expect(spent).toBe(BigInt(inputTokens + outputTokens));
  });

  it('bills the reported usage, never an estimate, when the answer has one', async () => {
    const { spent, needAuth } = await serve(streamingProvider([
      textDelta('A much longer answer than the usage below would suggest, on purpose.'),
      chunk({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
      DONE,
    ]));
    expect(needAuth).toMatchObject({ inputTokens: '3', outputTokens: '2', lastRequestCost: '5' });
    expect(spent).toBe(5n);
  });

  it('reads an event whose JSON spans several data lines, and data lines without a space', async () => {
    const multiline = `data: {"choices":[{"index":0,\ndata: "delta":{"content":"Seeds "}}]}\n\n`;
    const unspaced = `data:{"choices":[{"index":0,"delta":{"content":"grow."}}]}\n\n`;
    const { needAuth } = await serve(streamingProvider([multiline, unspaced, DONE]));
    expect(needAuth?.outputTokens).toBe(String(estimateTokensFromText('Seeds grow.')));
  });

  it('reads a stream written with no blank lines between its events', async () => {
    const events = ['data: {"choices":[{"index":0,"delta":{"content":"Seeds "}}]}\n', 'data: {"choices":[{"index":0,"delta":{"content":"grow."}}]}\n', 'data: [DONE]\n'];
    const { spent, needAuth } = await serve(streamingProvider(events));
    const outputTokens = estimateTokensFromText('Seeds grow.');
    expect(needAuth).toMatchObject({ outputTokens: String(outputTokens), lastRequestCost: String(REQUEST_TOKENS + outputTokens) });
    expect(spent).toBe(BigInt(REQUEST_TOKENS + outputTokens));
  });

  it('tells the operator once per service that its upstream sends no usage figure', async () => {
    const emit = vi.fn(() => true);
    await serve(streamingProvider([textDelta('Seeds grow.'), DONE]), { emit, times: 2 });
    expect(emit.mock.calls.filter(([event]) => event === 'provider:usage-missing')).toEqual([['provider:usage-missing', { provider: 'p', service: 'test-model' }]]);
  });

  it('does not tell the operator about an upstream that reports usage', async () => {
    const emit = vi.fn(() => true);
    await serve(streamingProvider([textDelta('Seeds grow.'), chunk({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }), DONE]), { emit });
    expect(emit.mock.calls.some(([event]) => event === 'provider:usage-missing')).toBe(false);
  });

  it('charges a stream that ends with no finish signal for the prompt and the text that arrived', async () => {
    const { spent, needAuth } = await serve(streamingProvider([textDelta('Seeds store'), textDelta(' a young plant.')]));
    const outputTokens = estimateTokensFromText('Seeds store a young plant.');
    expect(needAuth).toMatchObject({
      inputTokens: String(REQUEST_TOKENS),
      outputTokens: String(outputTokens),
      lastRequestCost: String(REQUEST_TOKENS + outputTokens),
    });
    expect(spent).toBe(BigInt(REQUEST_TOKENS + outputTokens));
  });

  it('bills the reported usage when the usage event spans several data lines', async () => {
    const usage = 'data: {"choices":[],\ndata: "usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n';
    const { spent, needAuth } = await serve(streamingProvider([textDelta('A much longer answer than the usage below would suggest, on purpose.'), usage, DONE]));
    expect(needAuth).toMatchObject({ inputTokens: '3', outputTokens: '2', lastRequestCost: '5' });
    expect(spent).toBe(5n);
  });

  it('charges nothing by estimate for a stream that failed', async () => {
    const { spent, needAuth } = await serve(streamingProvider([textDelta('Seeds store'), 'event: error\ndata: upstream dropped\n\n']));
    expect(needAuth?.lastRequestCost).toBe('0');
    expect(spent).toBe(0n);
  });

  it('charges nothing for every stream the buyer refuses to be charged for', async () => {
    const usage = chunk({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } });
    const errors = ['event: error\ndata: upstream dropped\n\n', 'data: {"error":{"message":"busy"}}\n\n', 'data: {"type":"error","error":{"type":"overloaded_error"}}\n\n', 'data: {"type":"response.failed","response":{"error":{"code":"server_error"}}}\n\n', 'event: error\rdata: upstream dropped\r\r'];
    const refused: string[] = [];
    for (const before of [[], [chunk({ choices: [{ index: 0, delta: { role: 'assistant' } }] })], [chunk({ type: 'message_start', message: { type: 'message', content: [], usage: { input_tokens: 0, output_tokens: 0 } } })], [textDelta('Seeds')], [usage], [textDelta('Seeds'), usage]]) {
      for (const ending of [[], ...errors.map((error) => [error]), ...errors.map((error) => [error, usage]), [DONE]]) {
        const events = [...before, ...ending];
        if (!failedStreamOwesNothing(encoder.encode(events.join('')))) continue;
        refused.push(events.join(''));
        expect((await serve(streamingProvider(events))).spent, events.join('')).toBe(0n);
      }
    }
    // Four readable errors, after nothing, an opening frame of either API or text; never with a usage report.
    expect(refused).toHaveLength(16);
  });

  it('bills a stream by its first frame too, as the buyer prices it', async () => {
    const usage = chunk({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20 } });
    for (const [firstFrame, tokens] of [[usage, 1020], ['event: error\ndata: upstream dropped\n\n', 0]] as const) {
      const { response, chunks, spent } = await serve(streamingProvider([textDelta('Seeds')], PRICE, firstFrame));
      const sent = Buffer.concat([response.body, Buffer.from(chunks.join(''))]);
      const priced = usageForBilling(REQUEST_BODY, { statusCode: 200, body: sent }).usage;
      expect(priced.inputTokens + priced.outputTokens).toBe(tokens);
      expect(spent).toBe(computeCostUsdc(priced.freshInputTokens, priced.outputTokens, PRICE, priced.cachedInputTokens));
    }
  });

  it('bills usage in the first frame of a stream the upstream failed, and nothing for one it cuts itself, as the buyer prices them', async () => {
    const opening = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1000,"output_tokens":0}}}\n\n';
    const overloaded = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
    const failedUpstream = streamingProvider([overloaded], PRICE, opening);
    const throws: Provider = {
      ...streamingProvider([]),
      handleRequestStream: vi.fn(async (request: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
        callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: encoder.encode(opening) });
        throw new Error('socket hang up');
      }),
    };
    for (const [name, provider, ending, charged] of [
      ['failed upstream', failedUpstream, overloaded, 1000n],
      ['cut by the seller', throws, `event: error\ndata: ${PROVIDER_FAILURE_MESSAGE}\n\n`, 0n],
    ] as const) {
      const { response, chunks, spent, needAuth } = await serve(provider);
      expect(chunks.join(''), name).toBe(ending);
      expect([spent, needAuth!.lastRequestCost], name).toEqual([charged, String(charged)]);
      const sent = Buffer.concat([response.body, Buffer.from(chunks.join(''))]);
      const priced = usageForBilling(REQUEST_BODY, { statusCode: response.statusCode, body: sent }).usage;
      expect(computeCostUsdc(priced.freshInputTokens, priced.outputTokens, PRICE, priced.cachedInputTokens), name).toBe(charged);
    }
  });

  it('ends a stream the provider fails mid-line or mid-event with an error event of its own, and charges nothing by estimate', async () => {
    const cuts: Array<[string, string]> = [
      ['data: {"choices":[{"index":0,"delta":{"content":"Se', '\n\n'],
      ['data: {"choices":[{"index":0,"delta":{"content":"Seeds"}}]}\n', '\n'],
      ['data: {"choices":[{"index":0,"delta":{"content":"Seeds"}}]}\n\n', ''],
    ];
    for (const [streamed, closing] of cuts) {
      const provider = streamingProvider([]);
      provider.handleRequestStream = vi.fn(async (request: SerializedHttpRequest, callbacks: ProviderStreamCallbacks) => {
        callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
        callbacks.onResponseChunk({ requestId: request.requestId, data: encoder.encode(streamed), done: false });
        throw new Error('upstream reset');
      });
      const { spent, needAuth, chunks } = await serve(provider);
      expect(chunks.join('').startsWith(`${streamed}${closing}event: error\ndata: `), JSON.stringify(streamed)).toBe(true);
      expect(needAuth?.lastRequestCost ?? '0').toBe('0');
      expect(spent).toBe(0n);
    }
  });

  it('charges nothing by estimate for a stream whose error event spans several data lines', async () => {
    const { spent, needAuth } = await serve(streamingProvider([textDelta('Seeds store'), 'data: {"error":\ndata: {"message":"failed"}}\n\n']));
    expect(needAuth?.lastRequestCost).toBe('0');
    expect(spent).toBe(0n);
  });

  it('charges nothing by estimate for a failed stream a provider buffered into one answer', async () => {
    const body = [textDelta('Seeds store'), 'event: error\ndata: upstream dropped\n\n'].join('');
    const provider = plainProvider(200, null);
    provider.handleRequest = vi.fn(async (request: SerializedHttpRequest) => ({
      requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: encoder.encode(body),
    }));
    const { spent, needAuth } = await serve(provider);
    expect(needAuth?.lastRequestCost).toBe('0');
    expect(spent).toBe(0n);
  });

  it('charges nothing for an upstream error', async () => {
    const { spent, needAuth } = await serve(plainProvider(500, { choices: [{ index: 0, message: { role: 'assistant', content: 'never delivered' } }] }));
    expect(needAuth?.lastRequestCost).toBe('0');
    expect(spent).toBe(0n);
  });

  it('charges nothing for a client error whose body reports usage', async () => {
    const { spent, needAuth } = await serve(plainProvider(400, {
      error: { type: 'invalid_request_error', message: 'image too large' },
      usage: { prompt_tokens: 250_000, completion_tokens: 0, total_tokens: 250_000 },
    }));
    expect(needAuth?.lastRequestCost).toBe('0');
    expect(spent).toBe(0n);
  });

  it('charges nothing for an answer that is not a chat answer', async () => {
    const { spent, needAuth } = await serve(plainProvider(200, { ok: true }));
    expect(needAuth?.lastRequestCost).toBe('0');
    expect(spent).toBe(0n);
  });

  it('never charges a free service', async () => {
    const { spent, needAuth } = await serve(streamingProvider([textDelta('Free words.'), DONE], { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }));
    expect(needAuth).toBeUndefined();
    expect(spent).toBe(0n);
  });
});

describe('seller request paths', () => {
  const chatAnswer = { choices: [{ index: 0, message: { role: 'assistant', content: 'hi' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };

  it.each([
    ['a chat request to an image service', '/v1/chat/completions', ['openai-images']],
    ['a legacy completion to a chat service', '/v1/completions', ['openai-chat-completions']],
    ['an image request to a chat service', '/v1/images/generations', ['openai-chat-completions']],
  ] as const)('refuses %s before billing or reaching the provider', async (_shape, path, protocols) => {
    const provider = { ...plainProvider(200, chatAnswer), serviceApiProtocols: { 'test-model': [...protocols] } };
    const { response, spent, needAuth } = await serve(provider, { path });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(new TextDecoder().decode(response.body)).error.code).toBe('invalid_billing_request');
    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(needAuth).toBeUndefined();
    expect(spent).toBe(0n);
  });

  it.each([
    ['a path not in normal form', '/v1/./chat/completions', ['openai-chat-completions'], 'invalid_request_path'],
    ['an API the service does not offer', '/v1/chat/completions', ['openai-images'], 'invalid_billing_request'],
  ] as const)('refuses %s before asking a buyer with no channel to pay', async (_shape, path, protocols, code) => {
    const provider = { ...plainProvider(200, chatAnswer), serviceApiProtocols: { 'test-model': [...protocols] } };
    const { response, paymentRequired } = await serve(provider, { path, session: false });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(new TextDecoder().decode(response.body)).error.code).toBe(code);
    expect(paymentRequired).toBe(0);
    expect(provider.handleRequest).not.toHaveBeenCalled();
  });

  it('serves a request on its own protocol', async () => {
    const provider = { ...plainProvider(200, chatAnswer), serviceApiProtocols: { 'test-model': ['openai-chat-completions' as const] } };
    const { response } = await serve(provider, { path: '/v1/chat/completions' });
    expect(response.statusCode).toBe(200);
    expect(provider.handleRequest).toHaveBeenCalledTimes(1);
  });

  // The buyer translates before sending; the seller forwards as received, so an untranslated request never reaches the upstream.
  it('refuses a request on a protocol the buyer could translate to it, sent untranslated, before billing or reaching the provider', async () => {
    const provider = { ...plainProvider(200, chatAnswer), serviceApiProtocols: { 'test-model': ['openai-chat-completions' as const] } };
    const { response, code, spent, needAuth } = await serve(provider, { path: '/v1/messages' });
    expect(response.statusCode).toBe(404);
    expect(code).toBe('endpoint_not_served');
    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(needAuth).toBeUndefined();
    expect(spent).toBe(0n);
  });

  it('refuses a request on a path no protocol claims before billing or reaching the provider', async () => {
    const provider = { ...plainProvider(200, chatAnswer), serviceApiProtocols: { 'test-model': ['openai-chat-completions' as const] } };
    const { response, code, spent, needAuth } = await serve(provider, { path: '/v1/embeddings' });
    expect(response.statusCode).toBe(404);
    expect(code).toBe('endpoint_not_served');
    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(needAuth).toBeUndefined();
    expect(spent).toBe(0n);
  });

  it.each([
    ['a dot segment', '/v1/./chat/completions'],
    ['a parent segment', '/x/../v1/chat/completions'],
    ['a parent segment after a known prefix', '/v1/responses/../chat/completions'],
    ['an encoded dot segment', '/v1/%2e/chat/completions'],
    ['an encoded parent segment', '/x/%2E%2e/v1/chat/completions'],
    ['an encoded letter', '/v1/chat/complet%69ons'],
    ['an encoded slash', '/v1%2Fchat%2Fcompletions'],
    ['an empty segment', '/v1//chat/completions'],
    ['a leading double slash', '//v1/chat/completions'],
    ['backslashes', '/v1\\chat\\completions'],
    ['no leading slash', 'v1/chat/completions'],
    ['a control character', '/v1/\tchat/completions'],
    ['a fragment', '/v1/responses#/../chat/completions'],
    ['a path parameter', '/v1;x=1/chat/completions'],
    ['a trailing slash', '/v1/audio/speech/'],
  ])('refuses a path with %s before billing or reaching the provider', async (_shape, path) => {
    const provider = plainProvider(200, chatAnswer);
    const { response, spent, needAuth } = await serve(provider, { path });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(new TextDecoder().decode(response.body)).error.code).toBe('invalid_request_path');
    expect(provider.handleRequest).not.toHaveBeenCalled();
    expect(needAuth).toBeUndefined();
    expect(spent).toBe(0n);
  });

  it.each([
    ['the plain path', '/v1/chat/completions'],
    ['a query string, whatever it holds', '/v1/messages?beta=true&next=/a/../b%2F'],
  ])('serves %s', async (_shape, path) => {
    const provider = plainProvider(200, chatAnswer);
    const { response } = await serve(provider, { path });
    expect(response.statusCode).toBe(200);
    expect(provider.handleRequest).toHaveBeenCalledTimes(1);
  });

  // In normal form, so not refused as a path, but no endpoint of a protocol the service offers.
  it.each([
    ['a colon in a segment', '/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse'],
    ['a dot inside a segment', '/v1/models.v2/chat.completions'],
    ['a resource id', '/v1/responses/resp_1-a~b/cancel'],
  ])('refuses %s as no endpoint of the service, not as a path', async (_shape, path) => {
    const provider = plainProvider(200, chatAnswer);
    const { response, code } = await serve(provider, { path });
    expect(response.statusCode).toBe(404);
    expect(code).toBe('endpoint_not_served');
    expect(provider.handleRequest).not.toHaveBeenCalled();
  });
});
