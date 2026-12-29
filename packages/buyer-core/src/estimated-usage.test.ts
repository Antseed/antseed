import { describe, expect, it } from 'vitest';
import { boundedUsage, estimatePromptTokensForChecks, estimateRequestPromptTokens, requestInputLimit, usageForBilling } from './estimated-usage.js';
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

describe('requestInputLimit', () => {
  const bytes = (request: object) => new TextEncoder().encode(JSON.stringify(request));
  const chat = (content: unknown, extra: object = {}) => bytes({ model: 'm', messages: [{ role: 'user', content }], ...extra });
  const PNG = `data:image/png;base64,${'iVBORw0KGgo'.repeat(40_000)}`;

  // [content, the most tokens an upstream counts for each token of our estimate]: the highest of three open tokenizers.
  it.each([
    ['server log', '2026-01-05T14:03:27.518Z INFO [7f0c1e2a-93b4-4d51-8e6f-0a2b4c6d8e90] GET /api/v1/items/481516 200 42ms\n', 2.21],
    ['table of numbers', '481.5162,342.0042,815.1623,420.0815,162.3420,81.5162\n', 2.22],
    ['hex', `${'9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'}\n`, 4.79],
    ['Hindi', 'विक्रेता प्रत्येक अनुरोध को निकटतम प्रदाता को भेजने से पहले उसकी जाँच करता है। ', 4.05],
    ['Thai', 'ผู้ขายจะตรวจสอบทุกคำขอก่อนส่งต่อไปยังผู้ให้บริการที่ใกล้ที่สุด ', 2.61],
  ])('reaches what an upstream counts for text it splits finely: %s', (_name, text, most) => {
    const body = chat(text.repeat(2_000));
    expect(requestInputLimit(body).prompt).toBeGreaterThanOrEqual(estimateRequestPromptTokens(body) * most);
  });

  it.each([
    ['prose', 'The seller checks every request before it goes to the nearest provider. '],
    ['code', 'if (level.cachedInputPrice === undefined) return level.inputPrice;\n'],
    ['Chinese', '卖家在把每个请求转发给最近的供应商之前都会先进行检查。'],
  ])('reaches twice the estimate, and no more, for %s', (_name, text) => {
    const body = chat(text.repeat(2_000));
    expect(requestInputLimit(body).prompt).toBe(estimateRequestPromptTokens(body) * 2);
  });

  // The estimate of a long prompt reads 8 samples of 8 KB.
  it.each([
    ['blanks where it is sampled, prose between', ' ', 'The seller checks every request before it goes to the nearest provider. ', 0.9],
    ['prose where it is sampled, numbers between', 'The seller checks it. ', '481.5162,342.0042,815.1623,420.0815,162.3420,81.5162\n', 2.22],
  ])('reads the whole of a long prompt: %s', (_name, sampled, between, most) => {
    const text = [...between.repeat(1_150_000 / between.length)];
    for (let i = 0; i < 8; i += 1) {
      const start = Math.max(0, Math.floor(i * (text.length - 8_192) / 7) - 1_000);
      text.splice(start, 10_000, ...sampled.repeat(10_000 / sampled.length + 1).slice(0, 10_000));
    }
    const body = chat(text.join(''));
    expect(estimateRequestPromptTokens(body)).toBeLessThan(estimateTokensFromBytes(body) * 0.8);
    expect(requestInputLimit(body).prompt).toBeGreaterThanOrEqual(estimateTokensFromBytes(body) * most);
  });

  it('counts an image as the largest one an upstream reads, however it is sent, and never by its bytes', () => {
    const own = requestInputLimit(chat([{ type: 'image_url' }]));
    for (const url of [PNG, 'https://example.com/seed.png']) {
      const limit = requestInputLimit(chat([{ type: 'image_url', image_url: { url } }]));
      expect(limit).toEqual({ prompt: own.prompt + 5_160, size: own.size + 5_160, namesStoredInput: false, counted: own.counted! + 5_160 });
    }
  });

  // Every place the three APIs take image data in.
  const inResult = (content: unknown) => ({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content }] }] });
  const SOURCE = { type: 'base64', media_type: 'image/png', data: PNG };
  it.each<[string, object]>([
    ['a Chat answer sent back', { messages: [{ role: 'assistant', content: '', images: [{ type: 'image_url', image_url: { url: PNG } }] }] }],
    ['a Messages tool result', inResult([{ type: 'image', source: SOURCE }])],
    ['a Messages document', { messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'content', content: [{ type: 'image', source: SOURCE }] } }] }] }],
    ['a Messages document in a tool result', inResult([{ type: 'document', source: { type: 'content', content: [{ type: 'image', source: SOURCE }] } }])],
    ['a Responses function output', { input: [{ type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: PNG }] }] }],
    ['a Responses custom tool output', { input: [{ type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: PNG }] }] }],
    ['a Responses computer output', { input: [{ type: 'computer_call_output', call_id: 'c1', output: { type: 'computer_screenshot', image_url: PNG } }] }],
    ['a Responses image the model made', { input: [{ type: 'image_generation_call', id: 'ig_1', status: 'completed', result: PNG }] }],
    ['a Responses code interpreter output', { input: [{ type: 'code_interpreter_call', id: 'ci_1', code: 'plot()', outputs: [{ type: 'image', url: PNG }] }] }],
  ])('counts the image in %s as an image', (_name, request) => {
    const body = bytes(request);
    expect(requestInputLimit(body).prompt).toBeGreaterThanOrEqual(5_160);
    expect(requestInputLimit(body).prompt).toBeLessThan(5_160 + 400);
  });

  it('counts the bytes of a request and 32,768 tokens a seller may add, and an unbroken text of megabytes', () => {
    const body = chat('QUJD'.repeat(2_500_000));
    expect(requestInputLimit(body)).toMatchObject({ namesStoredInput: false, counted: body.length + 32_768 });
    expect(requestInputLimit(body).prompt).toBeGreaterThan(10_000_000);
  });

  it.each([
    ['a stored response', { previous_response_id: 'resp_1' }],
    ['a conversation', { conversation: 'conv_1' }],
    ['a conversation object', { conversation: { id: 'conv_1' } }],
    ['a stored prompt', { prompt: { id: 'pmpt_1', version: '2' } }],
    ['a stored item', { input: [{ type: 'item_reference', id: 'msg_1' }] }],
    ['a Chat file by id', { messages: [{ role: 'user', content: [{ type: 'file', file: { file_id: 'file_1' } }] }] }],
    ['a Chat file by link', { messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'a.pdf', file_data: 'https://example.com/a.pdf' } }] }] }],
    ['a Chat video by link', { messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: 'https://example.com/a.mp4' } }] }] }],
    ['a Responses video by link', { input: [{ role: 'user', content: [{ type: 'input_video', video_url: 'https://example.com/a.mp4' }] }] }],
    ['a Responses file by link', { input: [{ role: 'user', content: [{ type: 'input_file', file_url: 'https://example.com/a.pdf' }] }] }],
    ['a document by link in a tool result', { messages: [{ role: 'user', content: [{ type: 'tool_result', content: [{ type: 'document', source: { type: 'url', url: 'https://example.com/a.pdf' } }] }] }] }],
  ])('names stored input: %s', (_name, request) => {
    expect(requestInputLimit(bytes(request))).toEqual({ prompt: expect.any(Number), size: expect.any(Number), namesStoredInput: true });
  });

  it.each([
    ['web search', { tools: [{ type: 'web_search_20260318', name: 'web_search' }] }],
    ['file search', { tools: [{ type: 'file_search', vector_store_ids: ['vs_1'] }] }],
    ['an MCP server', { mcp_servers: [{ type: 'url', url: 'https://example.com/mcp', name: 'a' }] }],
    ['Chat web search', { web_search_options: {} }],
  ])('leaves room for what a tool of the upstream adds: %s', (_name, extra) => {
    expect(requestInputLimit(chat('Hi', extra))).toEqual({ prompt: expect.any(Number), size: expect.any(Number), namesStoredInput: false });
  });

  it('names nothing and leaves no such room for empty ids, images, inline files and tools the client runs', () => {
    const tools = [...['bash_20250124', 'text_editor_20250728', 'computer_20251124', 'computer_toolset_20260801', 'memory_20250818', 'custom'].map((type) => ({ type, name: 'web_search' })), { type: 'function', function: { name: 'web_search' } }, { name: 'mcp' }];
    const content = [{ type: 'input_image', file_id: 'file_1' }, { type: 'image', source: { type: 'file', file_id: 'file_1' } }, { type: 'file', file: { file_data: 'data:application/pdf;base64,QUJD' } }, { type: 'file', file: { file_data: 'QUJD' } }, { type: 'video_url', video_url: { url: 'data:video/mp4;base64,QUJD' } }, { type: 'document', source: { type: 'base64', data: 'QUJD' } }];
    const limit = requestInputLimit(chat(content, { tools, previous_response_id: '', conversation: null, mcp_servers: [], prompt: { id: '' }, input: [{ type: 'item_reference', id: '' }] }));
    expect(limit).toEqual({ prompt: expect.any(Number), size: expect.any(Number), namesStoredInput: false, counted: expect.any(Number) });
  });

  it('goes by the bytes of a body that is no JSON object', () => {
    expect(requestInputLimit(new TextEncoder().encode('Hi'))).toMatchObject({ namesStoredInput: false, counted: 2 + 32_768 });
  });
});

describe('boundedUsage', () => {
  it('keeps the cache writes of a figure it cuts, up to the fresh input that is left', () => {
    const usage = { inputTokens: 1_000_000, freshInputTokens: 900_000, cachedInputTokens: 100_000, cacheWriteInputTokens: 900_000, outputTokens: 10 };
    const cut = boundedUsage(usage, 1_000, 0);
    expect(cut.inputTokens).toBeLessThan(100_000);
    expect(cut.cacheWriteInputTokens).toBe(cut.freshInputTokens);
    expect(boundedUsage({ ...usage, cachedInputTokens: 0, freshInputTokens: 1_000_000, cacheWriteInputTokens: 500 }, 1_000, 0)).toMatchObject({ freshInputTokens: 33_768, cacheWriteInputTokens: 500 });
    const { cacheWriteInputTokens: _none, ...plain } = usage;
    expect(boundedUsage(plain, 1_000, 0)).not.toHaveProperty('cacheWriteInputTokens');
  });

  it('never counts more cache writes than fresh input, even within the input bound', () => {
    const usage = { inputTokens: 100, freshInputTokens: 60, cachedInputTokens: 40, cacheWriteInputTokens: 60, outputTokens: 5 };
    expect(boundedUsage(usage, 1_000, 1_000)).toBe(usage);
    expect(boundedUsage({ ...usage, cacheWriteInputTokens: 500 }, 1_000, 1_000)).toEqual(usage);
  });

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
