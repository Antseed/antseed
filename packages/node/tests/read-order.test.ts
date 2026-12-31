import { describe, expect, it } from 'vitest';
import { HYDRATED_READ_ORDER, isOrderAtLeastAsNew, latestReadSeq, nextReadSeq, replacesKnownRead, type ReadSeq } from '../src/reputation/read-order.js';

const NOW = 1_700_000_000_000;
const AHEAD = 5 * 60_000;

describe('read order', () => {
  it('counts up from what an earlier process saved', () => {
    const first = nextReadSeq();
    expect(first).toBeGreaterThan(HYDRATED_READ_ORDER);
    expect(nextReadSeq()).toBeGreaterThan(first);
  });

  it.each<[string, number, ReadSeq, number, ReadSeq, boolean]>([
    ['a later read with an earlier time', NOW - 60_000, 2, NOW, 1, true],
    ['an earlier read with a later time', NOW, 1, NOW - 60_000, 2, false],
    ['the same read', NOW, 1, NOW, 1, true],
    ['any read of this process over a saved one', NOW - 60_000, 1, NOW, HYDRATED_READ_ORDER, true],
    ['a read of this process with no known order over a saved one', NOW - 60_000, undefined, NOW, HYDRATED_READ_ORDER, true],
    ['a saved read over one of this process', NOW, HYDRATED_READ_ORDER, NOW - 60_000, 1, false],
    ['a saved read over one with no known order', NOW, HYDRATED_READ_ORDER, NOW - 60_000, undefined, false],
    ['the later of two saved reads', NOW, HYDRATED_READ_ORDER, NOW - 1, HYDRATED_READ_ORDER, true],
    ['the earlier of two saved reads', NOW - 1, HYDRATED_READ_ORDER, NOW, HYDRATED_READ_ORDER, false],
    ['by time when one order is not known', NOW - 1, undefined, NOW, 1, false],
  ])('%s', (_, at, seq, knownAt, knownSeq, expected) => {
    expect(isOrderAtLeastAsNew(at, seq, knownAt, knownSeq)).toBe(expected);
    expect(replacesKnownRead(at, seq, knownAt, knownSeq, NOW)).toBe(expected);
  });

  it('counts no read that is too far ahead of the clock, and none is held back by one', () => {
    for (const at of [NOW + AHEAD + 1, NaN, Infinity, null, undefined]) expect(replacesKnownRead(at, 2, undefined, undefined, NOW)).toBe(false);
    expect(replacesKnownRead(NOW + AHEAD, 1, undefined, undefined, NOW)).toBe(true);
    expect(replacesKnownRead(NOW, undefined, NOW + AHEAD + 1, undefined, NOW)).toBe(true);
    expect(replacesKnownRead(NOW, HYDRATED_READ_ORDER, NOW + AHEAD + 1, HYDRATED_READ_ORDER, NOW)).toBe(true);
    // The order still counts where it is known.
    expect(replacesKnownRead(NOW, 1, NOW + AHEAD + 1, 2, NOW)).toBe(false);
    expect(replacesKnownRead(NOW, HYDRATED_READ_ORDER, NOW + AHEAD + 1, 1, NOW)).toBe(false);
  });

  it('gives the last order of several, when all are known', () => {
    expect(latestReadSeq([HYDRATED_READ_ORDER, 3, 2])).toBe(3);
    expect(latestReadSeq([3, undefined])).toBeUndefined();
  });
});
