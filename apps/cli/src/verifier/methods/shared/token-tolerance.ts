// The exact token line the input overhead and billing checks hold a signed count against: a reference's count plus
// `percent` percent of it plus `tokens` tokens. Integer arithmetic, so the line is exact. Pure, with no imports: the
// billing judge's purity rests on it.

/** A tolerance of `percent` percent of a token count plus `tokens` tokens. */
export interface TokenTolerance {
  readonly percent: number
  readonly tokens: number
}

/** Whether `count` is above `reference` by more than the tolerance. */
export function overTokenLine(count: number, reference: number, tolerance: TokenTolerance): boolean {
  return (count - reference) * 100 > tolerance.percent * reference + tolerance.tokens * 100
}

/** Whether `count` is within the tolerance of `reference`, on both sides. */
export function withinTokenLine(count: number, reference: number, tolerance: TokenTolerance): boolean {
  return Math.abs(count - reference) * 100 <= tolerance.percent * reference + tolerance.tokens * 100
}
