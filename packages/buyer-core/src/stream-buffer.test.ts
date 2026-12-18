import { describe, expect, it } from 'vitest';
import { estimateChatAnswerUsage } from './estimated-usage.js';
import { BoundedChunkBuffer, StreamingUsageTracker } from './stream-buffer.js';

const encoder = new TextEncoder();

describe('BoundedChunkBuffer', () => {
  it('rejects non-finite or < 1 maxBytes and floors valid fractional caps', () => {
    for (const invalid of [Number.NaN, 0, -1, 0.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => new BoundedChunkBuffer(invalid)).toThrow(RangeError);
    }
    const buf = new BoundedChunkBuffer(4.9);
    expect(buf.maxBytes).toBe(4);
    buf.push(new Uint8Array([1, 2, 3, 4, 5]));
    expect(buf.byteLength).toBe(4);
    expect([...buf.toUint8Array()]).toEqual([2, 3, 4, 5]);
  });

  it('retains exact bytes without eviction when within maxBytes', () => {
    const buf = new BoundedChunkBuffer(8);
    buf.push(new Uint8Array([1, 2, 3]));
    buf.push(new Uint8Array([4, 5, 6, 7, 8]));
    expect(buf.byteLength).toBe(8);
    expect([...buf.toUint8Array()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('evicts oldest bytes to keep only the trailing maxBytes window across many chunks', () => {
    const buf = new BoundedChunkBuffer(6);
    for (let i = 0; i < 100; i++) {
      buf.push(new Uint8Array([i]));
      expect(buf.byteLength).toBeLessThanOrEqual(6);
    }
    expect(buf.byteLength).toBe(6);
    expect([...buf.toUint8Array()]).toEqual([94, 95, 96, 97, 98, 99]);
  });

  it('detaches oversized single chunks and small views into oversized backing slabs', () => {
    const buf = new BoundedChunkBuffer(16);
    const huge = new Uint8Array(64 * 1024);
    huge.set([10, 11, 12, 13], huge.length - 4);
    buf.push(huge);
    expect(buf.byteLength).toBe(16);
    const out = buf.toUint8Array();
    expect(out.buffer.byteLength).toBe(16);
    expect([...out.subarray(-4)]).toEqual([10, 11, 12, 13]);

    const slabBuf = new BoundedChunkBuffer(64);
    const slab = new Uint8Array(128 * 1024);
    const view = slab.subarray(100, 108);
    view.set([1, 2, 3, 4, 5, 6, 7, 8]);
    slabBuf.push(view);
    expect(slabBuf.toUint8Array().buffer.byteLength).toBe(8);
    expect([...slabBuf.toUint8Array()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('detaches a large head chunk once more than half of it is evicted', () => {
    const buf = new BoundedChunkBuffer(8 * 1024);
    const first = new Uint8Array(6 * 1024).fill(1);
    const second = new Uint8Array(6 * 1024).fill(2);
    buf.push(first);
    buf.push(second);
    expect(buf.byteLength).toBe(8 * 1024);
    const retained = [...buf.retainedChunks()];
    expect(retained[0]!.length).toBe(2 * 1024);
    expect(retained[0]!.buffer.byteLength).toBe(2 * 1024);
  });

  it('clears retained chunks and resets byteLength', () => {
    const buf = new BoundedChunkBuffer(16);
    buf.push(new Uint8Array([1, 2, 3]));
    buf.clear();
    expect(buf.byteLength).toBe(0);
    expect([...buf.toUint8Array()]).toEqual([]);
  });
});

describe('StreamingUsageTracker', () => {
  it('folds Anthropic message_start and message_delta across arbitrary byte splits', () => {
    const stream = encoder.encode([
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 15_000, output_tokens: 1 } } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'héllo 🌍' } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { input_tokens: 20, output_tokens: 250 } })}\n\n`,
    ].join(''));

    const tracker = new StreamingUsageTracker();
    // Feed 7 bytes at a time, splitting UTF-8 code points and lines across chunks.
    for (let i = 0; i < stream.length; i += 7) {
      tracker.push(stream.subarray(i, i + 7));
    }
    expect(tracker.finish()).toEqual({
      reportedUsage: {
        inputTokens: 15_020,
        freshInputTokens: 20,
        cachedInputTokens: 15_000,
        outputTokens: 250,
      },
      estimatedChatOutputTokens: null,
    });
  });

  it('handles pretty-printed multi-line SSE JSON and line-delimited SSE without blank lines', () => {
    const pretty = encoder.encode([
      'data: {',
      'data:   "usage": {',
      'data:     "prompt_tokens": 120,',
      'data:     "completion_tokens": 45',
      'data:   }',
      'data: }',
      '',
      '',
    ].join('\n'));
    const t1 = new StreamingUsageTracker();
    t1.push(pretty);
    expect(t1.finish().reportedUsage).toEqual({ inputTokens: 120, freshInputTokens: 120, cachedInputTokens: 0, outputTokens: 45 });

    const lineDelimited = encoder.encode([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'a' } }] })}`,
      `data: ${JSON.stringify({ usage: { prompt_tokens: 50, completion_tokens: 12 } })}`,
    ].join('\n'));
    const t2 = new StreamingUsageTracker();
    t2.push(lineDelimited);
    expect(t2.finish().reportedUsage).toEqual({ inputTokens: 50, freshInputTokens: 50, cachedInputTokens: 0, outputTokens: 12 });
  });

  it('drops oversized newline-less lines and unbounded multi-line floods while still parsing later usage events', () => {
    const tracker = new StreamingUsageTracker();
    const junk = new Uint8Array(256 * 1024).fill(0x61);
    for (let i = 0; i < 8; i++) tracker.push(junk);
    tracker.push(encoder.encode('\n'));
    const openBrace = encoder.encode(`data: ${'{'.repeat(16 * 1024)}\n`);
    for (let i = 0; i < 80; i++) tracker.push(openBrace);
    tracker.push(encoder.encode(`data: ${JSON.stringify({ usage: { prompt_tokens: 300, completion_tokens: 80 } })}\n\n`));

    expect(tracker.finish().reportedUsage).toEqual({
      inputTokens: 300,
      freshInputTokens: 300,
      cachedInputTokens: 0,
      outputTokens: 80,
    });
  });

  it('matches full-stream fallback chat output estimation across many chunks and clears on error events', () => {
    const reqBody = encoder.encode(JSON.stringify({ model: 'k3', messages: [{ role: 'user', content: 'hi' }] }));
    const sentence = 'Seeds store a young plant, its food and a coat. ';
    const events: string[] = [];
    for (let i = 0; i < 300; i++) {
      events.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: sentence } }] })}\n\n`);
    }
    events.push('data: [DONE]\n\n');
    const fullBody = encoder.encode(events.join(''));
    const expected = estimateChatAnswerUsage(reqBody, fullBody)!;

    const tracker = new StreamingUsageTracker();
    for (let i = 0; i < fullBody.length; i += 257) {
      tracker.push(fullBody.subarray(i, i + 257));
    }
    const summary = tracker.finish();
    expect(summary.reportedUsage).toBeNull();
    expect(summary.estimatedChatOutputTokens).toBe(expected.outputTokens);

    const errored = new StreamingUsageTracker();
    errored.push(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\nevent: error\ndata: {"message":"boom"}\n\n`));
    expect(errored.finish()).toEqual({ reportedUsage: null, estimatedChatOutputTokens: null });
  });
});
