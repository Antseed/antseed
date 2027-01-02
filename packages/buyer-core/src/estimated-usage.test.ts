import { createStreamingAdapter } from '@antseed/api-adapter';
import { describe, expect, it } from 'vitest';
import { boundedUsage, estimatePromptTokensForChecks, usageForBilling } from './estimated-usage.js';
import { computeUsageCostUsdc, estimateTokensFromBytes, estimateTokensFromBytesSampled } from './pricing.js';

const encoder = new TextEncoder();
const IMAGE_DATA = 'A'.repeat(500_000);

/** A request parsed and the bytes it was parsed from, as a seller holds them. */
const request = (written: Record<string, unknown>) => {
  const body = encoder.encode(JSON.stringify(written));
  return { value: JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>, body };
};
const estimate = ({ value, body }: { value: Record<string, unknown>; body: Uint8Array }) => estimatePromptTokensForChecks(value, body);

describe('estimatePromptTokensForChecks', () => {
  it('estimates a request without images from its bytes, as before', () => {
    const plain = request({ model: 'm', messages: [{ role: 'user', content: 'seed '.repeat(50_000) }] });
    expect(estimate(plain)).toBe(estimateTokensFromBytesSampled(plain.body));
  });

  it('counts each image as the flat allowance in place of its data, wherever it sits', () => {
    const image = { type: 'image_url', image_url: { url: `data:image/png;base64,${IMAGE_DATA}` } };
    const withImages = request({ model: 'm', messages: [
      { role: 'user', content: [{ type: 'text', text: 'Compare these.' }, image] },
      { role: 'tool', tool_call_id: 't', content: [{ type: 'text', text: 'Screenshot:' }, image] },
    ] });
    const withoutData = request({ model: 'm', messages: [
      { role: 'user', content: [{ type: 'text', text: 'Compare these.' }, { type: 'image_url' }] },
      { role: 'tool', tool_call_id: 't', content: [{ type: 'text', text: 'Screenshot:' }, { type: 'image_url' }] },
    ] });
    expect(estimate(withImages)).toBe(estimateTokensFromBytesSampled(withoutData.body) + 2 * 1_290);
  });

  it('counts an image-shaped object outside a content part as text', () => {
    const toolInput = request({ model: 'm', messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'f', input: { type: 'image', source: { type: 'base64', data: IMAGE_DATA } } }] },
    ] });
    expect(estimate(toolInput)).toBe(estimateTokensFromBytesSampled(toolInput.body));
  });

  it('counts a part typed as an image without image fields as text', () => {
    const malformed = request({ model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', text: IMAGE_DATA }] }] });
    expect(estimate(malformed)).toBe(estimateTokensFromBytesSampled(malformed.body));
  });

  it('counts a document by its bytes', () => {
    const document = request({ model: 'm', messages: [{ role: 'user', content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: IMAGE_DATA } },
    ] }] });
    expect(estimate(document)).toBe(estimateTokensFromBytesSampled(document.body));
  });

  it('reads a request too wide to spread into one call', () => {
    const wide = request({ model: 'm', input: Array.from({ length: 200_000 }, () => 1) });
    expect(estimate(wide)).toBe(estimateTokensFromBytesSampled(wide.body));
  });
});

describe('usageForBilling of a stream with no usage figure that carries an error', () => {
  // The buyer and the seller may run different releases: a changed reading here is a charge they disagree on.
  it.each([
    [{ message: 'boom' }, false],
    [{}, false],
    [null, true],
    [[], true],
    ['', true],
    ['boom', true],
  ])('reads an error of %j as every release does (estimated: %s)', (error, estimated) => {
    const body = encoder.encode(`data: {"choices":[{"delta":{"content":"The sky is blue."}}]}\n\ndata: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`);
    const billed = usageForBilling(encoder.encode('{"model":"m","messages":[]}'), { statusCode: 200, body });
    expect(billed.estimated).toBe(estimated);
    expect(billed.usage.outputTokens > 0).toBe(estimated);
  });
});

describe('a translated stream and what is billed for it', () => {
  // A line break the adapter reads and the billing reader does not would make a whole answer free. The billing
  // reader stays as it is: an older buyer would refuse a charge that it reads as nothing.
  it.each([
    ['LF', '\n', true],
    ['CRLF', '\r\n', true],
    ['CR', '\r', false],
  ])('ends as a whole answer only where its usage is read: %s', (_label, lineBreak, read) => {
    const request = encoder.encode('{"model":"m","messages":[{"role":"user","content":"hi"}]}');
    for (const reported of [true, false]) {
      const body = encoder.encode([
        { choices: [{ index: 0, delta: { content: 'The sky is blue.' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...(reported ? { usage: { prompt_tokens: 5, completion_tokens: 2 } } : {}) },
        '[DONE]',
      ].map((data) => `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('').replaceAll('\n', lineBreak));
      const { usage, estimated } = usageForBilling(request, { statusCode: 200, body });
      expect([usage.outputTokens > 0, estimated]).toEqual([read, read && !reported]);
      if (reported && read) expect([usage.inputTokens, usage.outputTokens]).toEqual([5, 2]);
      for (const to of ['openai-responses', 'anthropic-messages'] as const) {
        const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to, fallbackModel: 'm' })!;
        adapter.adaptChunk({ requestId: 'r', data: body, done: true });
        expect(adapter.outcome() === 'completed').toBe(read);
      }
    }
  });
});

describe('usageForBilling of an answer with no usage figure and encrypted reasoning', () => {
  /** A made-up encrypted reasoning item: base64-like text the model never wrote as such. */
  const sealed = (() => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let seed = 7;
    return Array.from({ length: 2_400 }, () => alphabet[(seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) % 64]).join('');
  })();
  const visible = 'The sky is blue.';
  const zeroUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const requestBody = encoder.encode(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'What colour is the sky?' }] }));
  const visibleTokens = estimateTokensFromBytes(encoder.encode(visible));
  const message = {
    role: 'assistant',
    content: visible,
    reasoning_content: `__ENCRYPTED_REASONING__${sealed}`,
    reasoning_encrypted: true,
    reasoning_details: [{ type: 'reasoning.encrypted', format: 'openai-responses-v1', index: 0, data: sealed }],
  };

  it.each([
    ['sent whole', encoder.encode(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }], usage: zeroUsage }))],
    ['streamed', encoder.encode([
      `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { reasoning_content: message.reasoning_content, reasoning_encrypted: true } }] })}\n\n`,
      `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: visible }, finish_reason: 'stop' }], usage: zeroUsage })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''))],
  ])('does not bill the encrypted reasoning as output text (%s)', (_shape, body) => {
    const { usage, estimated } = usageForBilling(requestBody, { statusCode: 200, body });
    expect(estimated).toBe(true);
    expect(usage.outputTokens, `billed ${usage.outputTokens} output tokens for a ${visibleTokens}-token answer`).toBe(visibleTokens);
  });

  it('never bills more output than the request allowed', () => {
    const capped = encoder.encode(JSON.stringify({ model: 'test-model', max_tokens: 16, messages: [{ role: 'user', content: 'What colour is the sky?' }] }));
    const body = encoder.encode(JSON.stringify({ choices: [{ index: 0, message: { ...message, content: null }, finish_reason: 'length' }], usage: zeroUsage }));
    const { usage } = usageForBilling(capped, { statusCode: 200, body });
    expect(usage.outputTokens, `billed ${usage.outputTokens} output tokens on a 16-token cap`).toBeLessThanOrEqual(16);
  });

  it('caps a long visible answer at the request\'s limit', () => {
    const capped = encoder.encode(JSON.stringify({ model: 'test-model', max_tokens: 4, messages: [{ role: 'user', content: 'Tell me about seeds.' }] }));
    const body = encoder.encode(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'Seeds store a young plant, its food and a coat. '.repeat(4) }, finish_reason: 'length' }], usage: zeroUsage }));
    expect(usageForBilling(capped, { statusCode: 200, body }).usage.outputTokens).toBe(4);
  });

  it('allows the larger of the two chat limits for each of the n answers', () => {
    const answerText = 'Seeds store a young plant, its food and a coat. '.repeat(4);
    const answerTokens = estimateTokensFromBytes(encoder.encode(answerText));
    const body = encoder.encode(JSON.stringify({ choices: [0, 1].map((index) => ({ index, message: { role: 'assistant', content: answerText } })), usage: zeroUsage }));
    const limits = { max_completion_tokens: 1, max_tokens: answerTokens, n: 2 };
    const { usage } = usageForBilling(encoder.encode(JSON.stringify({ model: 'test-model', ...limits, messages: [] })), { statusCode: 200, body });
    expect(usage.outputTokens).toBe(estimateTokensFromBytes(encoder.encode(answerText + answerText)));
  });
});

describe('boundedUsage', () => {
  const reported = (inputTokens: number) => ({ inputTokens, freshInputTokens: inputTokens, cachedInputTokens: 0, outputTokens: 10 });

  it('counts the input added to a request up to 2,000,000 tokens, however long the answer took', () => {
    for (const elapsedMs of [20_000, 300_000, 1_800_000, undefined]) {
      const usage = boundedUsage(reported(4_000_000), 100, elapsedMs);
      expect(usage.inputTokens, `after ${elapsedMs} ms`).toBe(100 + 2_000_000);
      expect(usage.freshInputTokens).toBe(100 + 2_000_000);
    }
  });

  it('counts a stored conversation the size of a 1M context window in full once the time allows it', () => {
    expect(boundedUsage(reported(1_000_000), 100, 5_000)).toEqual(reported(1_000_000));
    expect(boundedUsage(reported(1_900_000), 100, 60_000)).toEqual(reported(1_900_000));
  });

  it('still counts added input by the time the buyer waited before the cap', () => {
    // 2 s: 32,768 + 2 × 200,000.
    expect(boundedUsage(reported(4_000_000), 100, 2_000).inputTokens).toBe(100 + 32_768 + 400_000);
  });
});

describe('boundedUsage of cached input', () => {
  const pricing = { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 1, outputUsdPerMillion: 1 };
  const requestBody = encoder.encode(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'Hi' }] }));
  const answer = (usage: Record<string, unknown>) => ({
    statusCode: 200,
    body: encoder.encode(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' } }], usage })),
  });
  const billed = (usage: Record<string, unknown>) =>
    boundedUsage(usageForBilling(requestBody, answer(usage)).usage, requestBody.length, 1_000);

  it('never counts more cached tokens than input tokens, even within the input bound', () => {
    const usage = boundedUsage({ inputTokens: 100, freshInputTokens: 0, cachedInputTokens: 10_000_000, outputTokens: 5 }, 1_000, 1_000);
    expect(usage.cachedInputTokens).toBe(100);
    expect(usage.freshInputTokens + usage.cachedInputTokens).toBeLessThanOrEqual(usage.inputTokens);
  });

  it('never counts fresh and cached tokens above the input tokens', () => {
    const usage = boundedUsage({ inputTokens: 100, freshInputTokens: 100, cachedInputTokens: 100, outputTokens: 5 }, 1_000, 1_000);
    expect(usage).toEqual({ inputTokens: 100, freshInputTokens: 0, cachedInputTokens: 100, outputTokens: 5 });
  });

  it('returns the usage unchanged when it is consistent and within bounds', () => {
    const usage = { inputTokens: 100, freshInputTokens: 40, cachedInputTokens: 60, outputTokens: 5 };
    expect(boundedUsage(usage, 1_000, 1_000)).toBe(usage);
  });

  it.each([
    ['prompt_tokens_details.cached_tokens', { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 10_000_000 } }],
    ['prompt_cache_hit_tokens beside prompt_tokens', { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 10_000_000 }],
    ['input_tokens_details.cached_tokens beside input_tokens', { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 10_000_000 } }],
  ])('prices cached tokens no higher than the prompt size (%s)', (_shape, usage) => {
    const counted = billed(usage);
    expect(counted.cachedInputTokens).toBeLessThanOrEqual(100);
    expect(computeUsageCostUsdc(counted, pricing)).toBe(computeUsageCostUsdc({ inputTokens: 100, cachedInputTokens: 100, outputTokens: 5 }, pricing));
  });

  it('bounds an inflated cache read in the separate shape by the input limit', () => {
    const counted = billed({ input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 10_000_000 });
    const maxInput = Math.ceil(requestBody.length + 32_768 + 200_000);
    expect(counted.inputTokens).toBe(maxInput);
    expect(counted.cachedInputTokens).toBeLessThanOrEqual(counted.inputTokens);
    expect(counted.freshInputTokens + counted.cachedInputTokens).toBeLessThanOrEqual(counted.inputTokens);
  });
});
