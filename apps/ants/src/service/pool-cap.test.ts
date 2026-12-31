import { describe, expect, it } from 'vitest';
import { capProjector, measurePoolPower } from './pool-cap.js';

const network = { totalPower: 1000n, totalWeightedPoints: 10_000n, budget: 10_000n, fromShareBps: 10_000, toShareBps: 1500 };
// Pool 1 has 700 of 1000 power and pool 2 has 300, with equal usage.
const pools = [{ agentId: 1, power: 700n, weightedPoints: 7000n }, { agentId: 2, power: 300n, weightedPoints: 3000n }];

describe('pool power cap', () => {
  it('counts a pool up to the share of the other pools\' power', () => {
    expect(measurePoolPower(700n, 1000n, 1500)).toEqual({ others: 300n, ceiling: 52n, counted: 52n });
    expect(measurePoolPower(40n, 1000n, 1500)).toEqual({ others: 960n, ceiling: 169n, counted: 40n });
  });

  it('caps nothing at 100% or for a pool alone', () => {
    expect(measurePoolPower(700n, 1000n, 10_000)).toMatchObject({ ceiling: null, counted: 700n });
    expect(measurePoolPower(700n, 700n, 1500)).toMatchObject({ ceiling: null, counted: 700n });
  });

  it('reprices an uncapped epoch under the cap and lists the other capped pools', () => {
    const project = capProjector(pools, network)!;
    // Counted power is 52 and 123; equal usage makes the rewards proportional to those weights.
    expect(project(1, 7000n, 700n)).toEqual({ reward: 2971n, countedPower: 52n, powerCeiling: 52n, rivals: [{ reward: 7028n, power: 300n, others: 700n }] });
    expect(project(2, 3000n, 300n).reward).toBe(7028n);
  });

  it('keeps the reward when the epoch was weighted with the same share', () => {
    expect(capProjector(pools, { ...network, fromShareBps: 1500 })!(1, 123n, 700n).reward).toBe(123n);
  });

  it('refuses to price an epoch from only some of its pools', () => {
    expect(capProjector(pools.slice(0, 1), network)).toBeNull();
  });
});
