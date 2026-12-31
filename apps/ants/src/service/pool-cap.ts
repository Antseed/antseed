/**
 * The AIP-8 pool power cap as the dashboard applies it. A pool's power counts toward its reward
 * weight up to `others × share / (1 − share)`, the same math as `AntseedPoolPowerCapPolicy`.
 * Stakers still split a pool's rewards by their raw position power.
 */
const BPS = 10_000n;

/** `ceiling` is null when nothing caps the pool; `others` is every other pool's raw power. */
export function measurePoolPower(power: bigint, totalPower: bigint, shareBps: number): { others: bigint; ceiling: bigint | null; counted: bigint } {
  const others = totalPower > power ? totalPower - power : 0n;
  const ceiling = shareBps >= Number(BPS) || others === 0n ? null : others * BigInt(shareBps) / (BPS - BigInt(shareBps));
  return { others, ceiling, counted: ceiling === null || power < ceiling ? power : ceiling };
}

export interface EpochPool { agentId: number; power: bigint; weightedPoints: bigint; }

/** One epoch's network totals, the share it was weighted with and the share to price it under. */
export interface EpochNetwork { totalPower: bigint; totalWeightedPoints: bigint; budget: bigint; fromShareBps: number; toShareBps: number; }

/** A pool the cap holds down: its reward, its raw power and the power of every other pool. */
export interface CappedRival { reward: bigint; power: bigint; others: bigint; }

export interface CapProjection {
  reward: bigint;
  countedPower: bigint;
  powerCeiling: bigint | null;
  /** The other capped pools, whose ceilings rise when stake is added to this one. */
  rivals: CappedRival[];
}

/**
 * Prices a past or running epoch under `toShareBps`. Points are usage × counted power, so each
 * pool's points scale with its counted power and the network total moves with them. That needs
 * every pool with usage: null when `pools` do not add up to the network's points.
 */
export function capProjector(pools: EpochPool[], network: EpochNetwork): ((agentId: number, reward: bigint, power: bigint) => CapProjection) | null {
  const { totalPower, totalWeightedPoints, budget, fromShareBps, toShareBps } = network;
  if (pools.reduce((sum, pool) => sum + pool.weightedPoints, 0n) !== totalWeightedPoints) return null;
  const rows = new Map(pools.map(pool => {
    const from = measurePoolPower(pool.power, totalPower, fromShareBps).counted;
    const to = measurePoolPower(pool.power, totalPower, toShareBps);
    return [pool.agentId, { ...pool, from, to, repriced: from === 0n ? pool.weightedPoints : pool.weightedPoints * to.counted / from }] as const;
  }));
  const total = [...rows.values()].reduce((sum, row) => sum + row.repriced, 0n);
  const capped = [...rows.values()].filter(row => row.to.counted < row.power && row.repriced > 0n);
  return (agentId, reward, power) => {
    const row = rows.get(agentId);
    const measured = measurePoolPower(power, totalPower, toShareBps);
    let priced = reward;
    if (fromShareBps !== toShareBps && total > 0n) {
      const from = measurePoolPower(power, totalPower, fromShareBps).counted;
      priced = from === 0n ? reward : reward * measured.counted * totalWeightedPoints / (from * total);
    }
    return {
      reward: priced,
      countedPower: row?.to.counted ?? measured.counted,
      powerCeiling: row?.to.ceiling ?? measured.ceiling,
      rivals: total > 0n ? capped.filter(rival => rival.agentId !== agentId)
        .map(rival => ({ reward: budget * rival.repriced / total, power: rival.power, others: rival.to.others })) : [],
    };
  };
}
