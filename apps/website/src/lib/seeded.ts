/** A seeded generator in [0, 1), a stand-in for Math.random: the same seed gives the same sequence, on every build and every test run. */
export function seeded(seed: number): () => number {
  let s = (seed * 48271 + 11) % 2147483647;
  const next = () => (s = (s * 16807) % 2147483647) / 2147483647;
  next(); next();
  return next;
}
