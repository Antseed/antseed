import { describe, expect, it } from 'vitest';
import { countedPower, countedShareBps, powerCeiling, rewardRepricer } from './pool-cap.js';

describe('pool power cap', () => {
  it('counts a pool up to the share of the other pools\' power', () => {
    expect(powerCeiling(700n, 1000n, 1500)).toBe(52n);
    expect(countedPower(700n, 1000n, 1500)).toBe(52n);
    expect(countedPower(40n, 1000n, 1500)).toBe(40n);
    expect(countedShareBps(700n, 1000n, 1500)).toBeLessThanOrEqual(1500);
    expect(countedShareBps(40n, 1000n, 1500)).toBe(400);
  });

  it('caps nothing at 100% or for a pool alone', () => {
    expect(powerCeiling(700n, 1000n, 10_000)).toBeNull();
    expect(countedPower(700n, 700n, 1500)).toBe(700n);
  });

  it('reprices an uncapped epoch so the capped pool gives up reward to the others', () => {
    // Pool 1 has 700 of 1000 power and equal usage per pool.
    const pools = [{ agentId: 1, power: 700n, weightedPoints: 7000n }, { agentId: 2, power: 300n, weightedPoints: 3000n }];
    const reprice = rewardRepricer(pools, 1000n, 10_000n, 10_000, 1500);
    // Pool 2 is over the ceiling too: 700 × 15 / 85 = 123.
    const counted1 = countedPower(700n, 1000n, 1500), counted2 = countedPower(300n, 1000n, 1500);
    const total = 10n * counted1 + 10n * counted2;
    expect(reprice(1, 7000n)).toBe(10_000n * 10n * counted1 / total);
    expect(reprice(2, 3000n)).toBe(10_000n * 10n * counted2 / total);
  });

  it('leaves rewards alone when the epoch was weighted with the same share', () => {
    const reprice = rewardRepricer([{ agentId: 1, power: 700n, weightedPoints: 10n }], 1000n, 10n, 1500, 1500);
    expect(reprice(1, 123n)).toBe(123n);
  });
});
