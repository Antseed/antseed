import { describe, expect, it } from 'vitest';
import { boundedUsage, estimatePromptTokensForChecks, failedStreamOwesNothing, PROVIDER_FAILURE_MESSAGE, usageForBilling } from './estimated-usage.js';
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

describe('usageForBilling of a stream that failed', () => {
  const requestBody = encoder.encode(JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'Tell me about seeds.' }] }));
  const opening = (inputTokens: number) => `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: inputTokens, output_tokens: 0 } } })}\n\n`;
  const overloaded = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
  const cut = `event: error\ndata: ${PROVIDER_FAILURE_MESSAGE}\n\n`;

  it.each([
    ['an error the upstream reported, after usage in the opening frame', opening(1000) + overloaded, 1000, false],
    ['an error the upstream reported, with no usage', opening(0) + overloaded, 0, true],
    ['a stream the seller cut, after usage in the opening frame', opening(1000) + cut, 0, true],
    ['a stream the seller cut mid-event', `${opening(1000)}data: {"type":"content\n\n${cut}`, 0, true],
    ['an answer that quotes the seller\'s failure text', `${opening(1000)}data: ${PROVIDER_FAILURE_MESSAGE}\n\n`, 1000, false],
  ])('%s', (_name, stream, inputTokens, owesNothing) => {
    const body = encoder.encode(stream);
    const billed = usageForBilling(requestBody, { statusCode: 200, body });
    expect(billed).toMatchObject({ usage: { inputTokens, outputTokens: 0 }, estimated: false, owesNothing });
    // Usage before a seller's cut is billed at nothing, but no reason to pay another seller too.
    expect(failedStreamOwesNothing(body)).toBe(owesNothing && !stream.includes('"input_tokens":1000'));
  });

  it('counts a failed stream as payable when an older seller reading reports cached tokens', () => {
    const cachedOnly = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"test-model","content":[],"usage":{"input_tokens":0,"prompt_tokens_details":{"cached_tokens":"1000"}}}}\n\n';
    const leadingSpace = ' data: {"usage":{"input_tokens":0,"prompt_tokens_details":{"cached_tokens":1000}}}\n\n';
    // A worker's sealed answer is charged by its own usage, so the seller's cut does not clear it either.
    for (const stream of [cachedOnly + overloaded, leadingSpace + overloaded, leadingSpace + cut]) {
      expect(failedStreamOwesNothing(encoder.encode(stream)), stream).toBe(false);
    }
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
