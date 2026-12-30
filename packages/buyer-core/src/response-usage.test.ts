import { describe, expect, it } from 'vitest';
import { computeCostUsdc, computeUsageCostUsdc } from './pricing.js';
import { parseResponseUsage } from './response-usage.js';

const encoder = new TextEncoder();
const stream = (...events: unknown[]): Uint8Array => encoder.encode(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`);
const chunk = (usage: Record<string, unknown> | null, content = '') => ({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content } }], usage });
/** $1 per million fresh input, $0.10 cached, $2 output: N tokens price to N base units at $1. */
const PRICE = { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1, outputUsdPerMillion: 2 };
const price = (usage: { freshInputTokens: number; outputTokens: number; cachedInputTokens: number }) => computeCostUsdc(usage.freshInputTokens, usage.outputTokens, PRICE, usage.cachedInputTokens);

describe('parseResponseUsage on a stream that reports usage more than once', () => {
  it('bills the final usage, not an early estimate mixed with it', () => {
    // An early chunk carries the upstream's estimate (no cache hits counted); the last carries the real usage.
    const body = stream(
      chunk({ prompt_tokens: 2_000, completion_tokens: 1, total_tokens: 2_001, estimated: true }, 'Blue'),
      chunk({ prompt_tokens: 4_000, completion_tokens: 6, total_tokens: 4_006, prompt_tokens_details: { cached_tokens: 3_000 } }, '.'),
    );
    const usage = parseResponseUsage(body);
    const reported = { inputTokens: 4_000, freshInputTokens: 1_000, cachedInputTokens: 3_000, outputTokens: 6 };
    expect(
      usage,
      `fresh ${usage.freshInputTokens} + cached ${usage.cachedInputTokens} for a ${reported.inputTokens}-token prompt: ` +
      `charged ${price(usage)} base units for usage that prices to ${price(reported)}`,
    ).toEqual(reported);
  });

  it('keeps the input and its cache hits from one report', () => {
    // Without any estimate flag: a report of fewer total tokens never lends its fresh count to a larger one.
    const body = stream(
      chunk({ prompt_tokens: 3_500, completion_tokens: 2, total_tokens: 3_502, prompt_tokens_details: { cached_tokens: 0 } }),
      chunk({ prompt_tokens: 4_000, completion_tokens: 6, total_tokens: 4_006, prompt_tokens_details: { cached_tokens: 3_000 } }),
    );
    const usage = parseResponseUsage(body);
    expect(usage.freshInputTokens + usage.cachedInputTokens, `fresh ${usage.freshInputTokens} + cached ${usage.cachedInputTokens}`).toBe(usage.inputTokens);
    expect(usage).toEqual({ inputTokens: 4_000, freshInputTokens: 1_000, cachedInputTokens: 3_000, outputTokens: 6 });
  });

  it('keeps the cache hits of an Anthropic message_start when the message_delta repeats only the fresh input', () => {
    const body = encoder.encode([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 15_000, output_tokens: 1 } } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { input_tokens: 20, output_tokens: 250 } })}\n\n`,
    ].join(''));
    expect(parseResponseUsage(body)).toEqual({ inputTokens: 15_020, freshInputTokens: 20, cachedInputTokens: 15_000, outputTokens: 250 });
  });

  it('reads the estimate mark where the usage is, in a Responses event', () => {
    const body = encoder.encode([
      `event: response.in_progress\ndata: ${JSON.stringify({ type: 'response.in_progress', response: { usage: { input_tokens: 120, output_tokens: 9, estimated: true } } })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 100, output_tokens: 5 } } })}\n\n`,
    ].join(''));
    expect(parseResponseUsage(body)).toEqual({ inputTokens: 100, freshInputTokens: 100, cachedInputTokens: 0, outputTokens: 5 });
  });

  it('never counts more cached tokens than input when a stream mixes the subset and the separate shape', () => {
    const body = encoder.encode([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 50, cache_read_input_tokens: 900, output_tokens: 1 } } })}\n\n`,
      `data: ${JSON.stringify(chunk({ prompt_tokens: 1_000, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 900 } }))}\n\n`,
    ].join(''));
    const usage = parseResponseUsage(body);
    expect(usage.cachedInputTokens).toBeLessThanOrEqual(usage.inputTokens);
    expect(usage.freshInputTokens + usage.cachedInputTokens).toBe(usage.inputTokens);
    expect(usage).toEqual({ inputTokens: 1_000, freshInputTokens: 100, cachedInputTokens: 900, outputTokens: 6 });
  });

  it('never counts more cached tokens than input when a cache count mid-stream is inflated', () => {
    const body = stream(
      chunk({ prompt_tokens: 100, completion_tokens: 1 }, 'Blue'),
      chunk({ prompt_tokens: 100, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 10_000_000 } }, '.'),
      chunk({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } }),
    );
    const usage = parseResponseUsage(body);
    expect(usage.cachedInputTokens).toBeLessThanOrEqual(usage.inputTokens);
    expect(usage.freshInputTokens + usage.cachedInputTokens).toBe(usage.inputTokens);
    expect(price(usage)).toBeLessThanOrEqual(price({ freshInputTokens: 100, cachedInputTokens: 0, outputTokens: 5 }));
  });

  it('bills an estimate marked as one when the stream reports nothing else', () => {
    const body = stream(chunk({ prompt_tokens: 2_000, completion_tokens: 9, total_tokens: 2_009, estimated: true }, 'Blue.'));
    expect(parseResponseUsage(body)).toEqual({ inputTokens: 2_000, freshInputTokens: 2_000, cachedInputTokens: 0, outputTokens: 9 });
  });
});

describe('parseResponseUsage and cache writes', () => {
  const encode = (events: unknown[]) => new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
  const start = { type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 30, output_tokens: 1 } } };

  it('reads a streamed cache write as part of the fresh input', () => {
    expect(parseResponseUsage(encode([start, { type: 'message_delta', usage: { output_tokens: 10 } }])))
      .toEqual({ inputTokens: 180, freshInputTokens: 130, cachedInputTokens: 50, cacheWriteInputTokens: 30, outputTokens: 10 });
  });

  it('bills a flat price the same whether or not a write count comes along, buffered and streamed', () => {
    const usage = { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 0, input_tokens_details: { cache_write_tokens: 30 } };
    for (const body of [new TextEncoder().encode(JSON.stringify({ usage })), encode([{ type: 'response.completed', response: { usage } }])]) {
      const read = parseResponseUsage(body);
      expect(read).toEqual({ inputTokens: 150, freshInputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 30, outputTokens: 0 });
      expect(computeUsageCostUsdc(read, { inputUsdPerMillion: 1, outputUsdPerMillion: 0 })).toBe(150n);
    }
  });

  it('keeps a write count that a later report of the same input leaves out, but not one it reports as 0 or for other input', () => {
    const first = chunk({ prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 30 } }, 'Blue');
    const writesAfter = (details: Record<string, unknown>) => parseResponseUsage(stream(first, chunk({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: details }))).cacheWriteInputTokens;
    expect(writesAfter({ cached_tokens: 10 })).toBe(30);
    expect(writesAfter({ cached_tokens: 10, cache_write_tokens: 0 })).toBeFalsy();
    expect(writesAfter({ cached_tokens: 20 })).toBeUndefined();
  });

  it('takes it from the report the input comes from', () => {
    const larger = { type: 'message_delta', usage: { input_tokens: 10, cache_read_input_tokens: 200, output_tokens: 10 } };
    expect(parseResponseUsage(encode([start, larger])))
      .toEqual({ inputTokens: 210, freshInputTokens: 10, cachedInputTokens: 200, outputTokens: 10 });
  });
});
