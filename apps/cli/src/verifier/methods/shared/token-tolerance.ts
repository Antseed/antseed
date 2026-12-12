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

/**
 * The largest group of `values` (sorted ascending) that all lie within reach of the group's smallest, as `within`
 * judges a candidate against that smallest value: its size and that smallest value (null when there are no values).
 * On a tie the first group is kept.
 */
export function largestSortedGroup(
  values: readonly number[],
  within: (candidate: number, start: number) => boolean,
): { size: number; first: number | null } {
  let size = 0
  let first: number | null = null
  for (let start = 0, end = 0; start < values.length; start += 1) {
    end = Math.max(end, start)
    while (end < values.length && within(values[end]!, values[start]!)) end += 1
    if (end - start > size) [size, first] = [end - start, values[start]!]
  }
  return { size, first }
}
