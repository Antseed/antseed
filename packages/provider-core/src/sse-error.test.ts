import { describe, expect, it } from 'vitest';
import { SseErrorDetector } from './sse-error.js';

const enc = new TextEncoder();

function feed(chunks: string[]): boolean {
  const detector = new SseErrorDetector();
  for (const chunk of chunks) detector.observe(enc.encode(chunk));
  detector.finish();
  return detector.failed;
}

describe('SseErrorDetector', () => {
  it('detects event: error, event: response.failed, and top-level JSON error payloads', () => {
    expect(feed(['event: error\ndata: {"message":"boom"}\n\n'])).toBe(true);
    expect(feed(['event: response.failed\ndata: {"type":"response.failed"}\n\n'])).toBe(true);
    expect(feed(['data: {"type":"response.failed","response":{"status":"failed"}}\n\n'])).toBe(true);
    expect(feed(['data: {"error":{"message":"overloaded"}}\n\n'])).toBe(true);
  });

  it('detects line-delimited errors on the first data line followed immediately by [DONE]', () => {
    expect(feed(['data: {"error":{"message":"overloaded"}}\ndata: [DONE]\n\n'])).toBe(true);
  });

  it('does not false-positive on pretty-printed multiline JSON with nested error objects or chat text mentioning error', () => {
    expect(feed([
      'data: {"choices":[{"delta":{"content":"hi"}}],"items":[\n' +
      'data: {"error":{"message":"not top-level"}}\n' +
      'data: ]}\n\n',
    ])).toBe(false);
    expect(feed(['data: {"choices":[{"delta":{"content":"an \\"error\\" happened, status failed"}}],"error":null}\n\n'])).toBe(false);
    expect(feed(['event: custom\ndata: {"response":{"status":"failed"}}\n\n'])).toBe(false);
  });

  it('handles CRLF split across chunks and bare CR line endings', () => {
    expect(feed(['event: response.failed\r', '\ndata: {"type":"response.failed"}\r', '\n\r', '\n'])).toBe(true);
    expect(feed(['data: {"error":{"message":"boom"}}\rdata: [DONE]\r\r'])).toBe(true);
    expect(feed(['data: {"choices":[{"delta":{"content":"ok"}}]}\r', '\n\r', '\n'])).toBe(false);
  });

  it('does not let an oversized non-data SSE comment corrupt a preceding data line in the same event', () => {
    const hugeComment = `:${'x'.repeat(4 * 1024 * 1024 + 32)}\n`;
    expect(feed(['data: {"error":{"message":"real error"}}\n', hugeComment, '\n'])).toBe(true);
  });
});
