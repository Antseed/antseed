import { describe, expect, it } from 'vitest';
import { measurePoolPower } from './pool-cap.js';

describe('pool power cap', () => {
  it('counts a pool up to the share of the other pools\' power', () => {
    expect(measurePoolPower(700n, 1000n, 1500)).toEqual({ others: 300n, counted: 52n });
    expect(measurePoolPower(40n, 1000n, 1500)).toEqual({ others: 960n, counted: 40n });
  });

  it('caps nothing at 100% or for a pool alone', () => {
    expect(measurePoolPower(700n, 1000n, 10_000).counted).toBe(700n);
    expect(measurePoolPower(700n, 700n, 1500).counted).toBe(700n);
  });
});
