/**
 * The AIP-8 pool power cap as the dashboard applies it. A pool's power counts toward its reward
 * weight up to `others × share / (1 − share)`, the same math as `AntseedPoolPowerCapPolicy`.
 * Stakers still split a pool's rewards by their raw position power.
 */
const BPS = 10_000n;

/** The ceiling on a pool's counted power, or null when nothing caps it. */
export function powerCeiling(power: bigint, totalPower: bigint, shareBps: number): bigint | null {
  const others = totalPower > power ? totalPower - power : 0n;
  if (shareBps >= Number(BPS) || others === 0n) return null;
  return others * BigInt(shareBps) / (BPS - BigInt(shareBps));
}

export function countedPower(power: bigint, totalPower: bigint, shareBps: number): bigint {
  const ceiling = powerCeiling(power, totalPower, shareBps);
  return ceiling === null || power < ceiling ? power : ceiling;
}

/** The pool's share of network power as the cap measures it: counted power against every other pool's power. */
export function countedShareBps(power: bigint, totalPower: bigint, shareBps: number): number {
  const counted = countedPower(power, totalPower, shareBps);
  const whole = (totalPower > power ? totalPower - power : 0n) + counted;
  return whole > 0n ? Number(counted * BPS / whole) : 0;
}

export interface EpochPool { agentId: number; power: bigint; weightedPoints: bigint; }

/**
 * What each pool's reward from a past or running epoch would be under `toShareBps` instead of the
 * share that epoch was weighted with. Points are usage × counted power, so each pool's points scale
 * with its counted power and the network total moves with them.
 */
export function rewardRepricer(pools: EpochPool[], totalPower: bigint, totalWeightedPoints: bigint,
  fromShareBps: number, toShareBps: number): (agentId: number, reward: bigint) => bigint {
  if (fromShareBps === toShareBps) return (_agentId, reward) => reward;
  const scales = new Map<number, [bigint, bigint]>();
  let total = totalWeightedPoints;
  for (const pool of pools) {
    const from = countedPower(pool.power, totalPower, fromShareBps);
    const to = countedPower(pool.power, totalPower, toShareBps);
    if (from === 0n || from === to) continue;
    scales.set(pool.agentId, [to, from]);
    total += pool.weightedPoints * to / from - pool.weightedPoints;
  }
  return (agentId, reward) => {
    if (total <= 0n || totalWeightedPoints <= 0n) return reward;
    const [to, from] = scales.get(agentId) ?? [1n, 1n];
    return reward * to * totalWeightedPoints / (from * total);
  };
}
