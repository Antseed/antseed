import { describe, expect, it } from 'vitest';
import { isStreamError, isStreamErrorType, SseLineScanner } from '../src/index.js';

describe('stream errors', () => {
  it('names an Anthropic error event and a failed OpenAI Responses event', () => {
    expect(isStreamErrorType('error')).toBe(true);
    expect(isStreamErrorType('response.failed')).toBe(true);
    expect(isStreamErrorType('response.completed')).toBe(false);
    expect(isStreamErrorType(undefined)).toBe(false);
  });

  it('reads an error event in every protocol, and an error object on any event', () => {
    expect(isStreamError({ type: 'error', error: { type: 'overloaded_error' } })).toBe(true);
    expect(isStreamError({ type: 'response.failed', response: { status: 'failed' } })).toBe(true);
    expect(isStreamError({ error: { message: 'boom' } })).toBe(true);
    expect(isStreamError({ choices: [{ delta: { content: 'ok' } }], error: null })).toBe(false);
    expect(isStreamError({ error: 'a string is no error object' })).toBe(false);
    expect(isStreamError({ error: [] })).toBe(false);
    expect(isStreamError({ type: 'response.completed' })).toBe(false);
  });
});

describe('SseLineScanner', () => {
  function collectLines(chunks: string[]): { lines: string[]; trailing: string } {
    const scanner = new SseLineScanner();
    const lines: string[] = [];
    let partial = '';
    for (const chunk of chunks) {
      scanner.push(chunk, (start, end, endsLine) => {
        partial += chunk.slice(start, end);
        if (endsLine) {
          lines.push(partial);
          partial = '';
        }
      });
    }
    return { lines, trailing: partial };
  }

  it('splits LF, bare CR, and CRLF identically across arbitrary chunk boundaries', () => {
    const body = 'event: msg\ndata: one\n\ndata: two\ntrailing';
    for (const variant of [body, body.replace(/\n/g, '\r\n'), body.replace(/\n/g, '\r')]) {
      for (const step of [variant.length, 1, 2, 5]) {
        const chunks: string[] = [];
        for (let i = 0; i < variant.length; i += step) chunks.push(variant.slice(i, i + step));
        expect(collectLines(chunks)).toEqual({
          lines: ['event: msg', 'data: one', '', 'data: two'],
          trailing: 'trailing',
        });
      }
    }
  });

  it('keeps a CRLF split by an empty chunk as one line break, while CR+CR produces a blank line', () => {
    expect(collectLines(['a\r', '', '\nb\r', '', '\n\r', '', '\nc'])).toEqual({
      lines: ['a', 'b', ''],
      trailing: 'c',
    });
    expect(collectLines(['a\r', '\r', 'b'])).toEqual({
      lines: ['a', ''],
      trailing: 'b',
    });
  });
});
