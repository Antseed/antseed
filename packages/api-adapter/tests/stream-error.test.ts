import { describe, expect, it } from 'vitest';
import { isStreamError, isStreamErrorType } from '../src/index.js';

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
