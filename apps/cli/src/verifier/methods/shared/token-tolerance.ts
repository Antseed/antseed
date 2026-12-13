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

/** A crowd's tally of its votes (`tallyCrowdVotes`). */
export interface CrowdVoteTally {
  /** The measured votes in ascending order, then a null for each vote that could not be read. */
  readonly votes: Array<number | null>
  /** How many votes were read. */
  readonly measured: number
  /** How many of them agree with the reference. */
  readonly agree: number
  /** The largest group of the votes off the reference that agree with the group's smallest. */
  readonly largestGroup: number
  /** That group's smallest vote; null when no vote is off the reference. */
  readonly groupFirst: number | null
  /** At least `corroboratingSellers` votes agree with the reference. */
  readonly corroborated: boolean
  /** A group of `outvoteSellers` or more off the reference outnumbers the votes that agree with it. */
  readonly outvoted: boolean
}

/**
 * The tally of a crowd of the model's sellers against the reference, the same for every check that holds the reference
 * to a crowd: the votes off the reference (`agreesWithReference` false) grouped as `largestSortedGroup` groups them
 * with `withinGroup`; the reference is corroborated by `corroboratingSellers` agreeing votes and outvoted by a group of
 * `outvoteSellers` or more that outnumbers them. `measured` are the votes that could be read, in any order, of `total`.
 */
export function tallyCrowdVotes(input: {
  measured: readonly number[]
  total: number
  agreesWithReference: (vote: number) => boolean
  withinGroup: (candidate: number, start: number) => boolean
  corroboratingSellers: number
  outvoteSellers: number
}): CrowdVoteTally {
  const measured = [...input.measured].sort((left, right) => left - right)
  const off = measured.filter((vote) => !input.agreesWithReference(vote))
  const { size: largestGroup, first: groupFirst } = largestSortedGroup(off, input.withinGroup)
  const agree = measured.length - off.length
  return {
    votes: [...measured, ...new Array<null>(input.total - measured.length).fill(null)],
    measured: measured.length,
    agree,
    largestGroup,
    groupFirst,
    corroborated: agree >= input.corroboratingSellers,
    outvoted: largestGroup >= input.outvoteSellers && largestGroup > agree,
  }
}
