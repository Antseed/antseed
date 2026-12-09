import { describe, expect, it } from 'vitest';
import { computeCostUsdc } from './pricing.js';
import { foldUsageReport, parseResponseUsage, readStreamEvents, streamUsage } from './response-usage.js';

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
    const reported = { inputTokens: 4_000, freshInputTokens: 1_000, cachedInputTokens: 3_000, cacheWriteInputTokens: 0, outputTokens: 6 };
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
    expect(usage).toEqual({ inputTokens: 4_000, freshInputTokens: 1_000, cachedInputTokens: 3_000, cacheWriteInputTokens: 0, outputTokens: 6 });
  });

  it('keeps the cache hits of an Anthropic message_start when the message_delta repeats only the fresh input', () => {
    const body = encoder.encode([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 15_000, output_tokens: 1 } } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { input_tokens: 20, output_tokens: 250 } })}\n\n`,
    ].join(''));
    expect(parseResponseUsage(body)).toEqual({ inputTokens: 15_020, freshInputTokens: 20, cachedInputTokens: 15_000, cacheWriteInputTokens: 0, outputTokens: 250 });
  });

  it('reads the estimate mark where the usage is, in a Responses event', () => {
    const body = encoder.encode([
      `event: response.in_progress\ndata: ${JSON.stringify({ type: 'response.in_progress', response: { usage: { input_tokens: 120, output_tokens: 9, estimated: true } } })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 100, output_tokens: 5 } } })}\n\n`,
    ].join(''));
    expect(parseResponseUsage(body)).toEqual({ inputTokens: 100, freshInputTokens: 100, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 5 });
  });

  it('bills an estimate marked as one when the stream reports nothing else', () => {
    const body = stream(chunk({ prompt_tokens: 2_000, completion_tokens: 9, total_tokens: 2_009, estimated: true }, 'Blue.'));
    expect(parseResponseUsage(body)).toEqual({ inputTokens: 2_000, freshInputTokens: 2_000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 9 });
  });
});

describe('cache writes in a streamed Anthropic answer (what billing reads)', () => {
  const sse = (...events: Array<[string, Record<string, unknown>]>) =>
    events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`).join('');
  const START = ['message_start', { message: { id: 'msg_1', usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 30, output_tokens: 1 } } }] as [string, Record<string, unknown>];

  it('takes the cache writes from message_start when message_delta reports output only', () => {
    const text = sse(START, ['message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } }], ['message_stop', {}]);
    expect(streamUsage(readStreamEvents(text))).toEqual({
      inputTokens: 180, freshInputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 30, outputTokens: 40,
    });
  });

  it('gives the same totals when message_delta repeats the cumulative cache counts', () => {
    const text = sse(
      START,
      ['message_delta', { delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 30, output_tokens: 40 } }],
      ['message_stop', {}],
    );
    expect(streamUsage(readStreamEvents(text))).toEqual({
      inputTokens: 180, freshInputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 30, outputTokens: 40,
    });
  });
});

describe('foldUsageReport', () => {
  const zero = { inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0 };

  it('takes the input split, writes included, from the report with the most input, and never sums reports', () => {
    const withWrites = { inputTokens: 180, outputTokens: 1, freshInputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 30 };
    const smaller = { inputTokens: 120, outputTokens: 40, freshInputTokens: 120, cachedInputTokens: 0, cacheWriteInputTokens: 0 };
    const expected = { inputTokens: 180, outputTokens: 40, freshInputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 30 };
    expect(foldUsageReport(foldUsageReport(zero, withWrites), smaller)).toEqual(expected);
    expect(foldUsageReport(foldUsageReport(zero, smaller), withWrites)).toEqual(expected);
  });

  it('lets a later report of equal input replace the split, and ignores a report without input', () => {
    const first = { inputTokens: 180, outputTokens: 1, freshInputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 30 };
    const later = { inputTokens: 180, outputTokens: 5, freshInputTokens: 180, cachedInputTokens: 0, cacheWriteInputTokens: 0 };
    expect(foldUsageReport(first, later)).toEqual({ ...later, outputTokens: 5 });
    expect(foldUsageReport(first, { ...zero, outputTokens: 9 })).toEqual({ ...first, outputTokens: 9 });
  });
});
