/**
 * The AIP-8 pool power cap as the dashboard applies it. A pool's power counts toward its reward
 * weight up to `others × share / (1 − share)`, the same math as `AntseedPoolPowerCapPolicy`.
 * Stakers still split a pool's rewards by their raw position power.
 */
const BPS = 10_000n;

export function measurePoolPower(power: bigint, totalPower: bigint, shareBps: number): { others: bigint; counted: bigint } {
  const others = totalPower > power ? totalPower - power : 0n;
  if (shareBps >= Number(BPS) || others === 0n) return { others, counted: power };
  const ceiling = others * BigInt(shareBps) / (BPS - BigInt(shareBps));
  return { others, counted: power < ceiling ? power : ceiling };
}
