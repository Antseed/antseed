import { describe, expect, it } from 'vitest';
import { staleStreamEvent } from './send-events';

describe('staleStreamEvent', () => {
  it('ignores an earlier send\'s late event once a follow-up was sent, over or not', () => {
    expect(staleStreamEvent(2, 1)).toBe(true);
  });

  it('takes the event of the latest send, stopped or not', () => {
    expect(staleStreamEvent(2, 2)).toBe(false);
    expect(staleStreamEvent(undefined, 1)).toBe(false);
  });

  it('takes untagged events, as an older main process sends them', () => {
    expect(staleStreamEvent(2, undefined)).toBe(false);
  });
});
