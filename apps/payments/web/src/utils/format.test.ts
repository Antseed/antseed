import { describe, expect, it } from 'vitest';
import { formatAntsAmount } from './format';

describe('formatAntsAmount', () => {
  it('shows four decimals by default and two for Antseed Colony, with the smallest shown below that', () => {
    expect(formatAntsAmount(0n)).toBe('0');
    expect(formatAntsAmount(1_234_567_000_000_000_000n)).toBe('1.2346');
    expect(formatAntsAmount(1_234_567_000_000_000_000n, 2)).toBe('1.23');
    expect(formatAntsAmount(50_000_000_000_000n)).toBe('< 0.0001');
    expect(formatAntsAmount(5_000_000_000_000_000n, 2)).toBe('< 0.01');
    expect(formatAntsAmount('2000000000000000000', 2)).toBe('2');
  });
});
