/**
 * Checks `verifier run` makes before sending anything, so problems on the auditor's side stop the
 * run with one clear message instead of turning into failed or UNDETERMINED audits.
 */

export const DEFAULT_MAX_RESERVE_AMOUNT_USDC = 1_000_000n

/** `$1.50`; USDC has 6 decimals. */
export function formatUsdcAmount(baseUnits: bigint): string {
  const whole = baseUnits / 1_000_000n
  const cents = (baseUnits % 1_000_000n) / 10_000n
  return `$${whole}.${cents.toString().padStart(2, '0')}`
}

/**
 * Each seller without an open payment channel needs a new one, which locks `reserve` of the
 * deposit until it closes. Null when the available deposit covers all of them.
 */
export function depositShortfall(input: {
  availableUsdc: bigint
  reserveUsdc: bigint
  newChannelCount: number
}): string | null {
  const needed = input.reserveUsdc * BigInt(input.newChannelCount)
  if (input.newChannelCount === 0 || input.availableUsdc >= needed) return null
  return `${input.newChannelCount} seller(s) need a new payment channel, each reserving ${formatUsdcAmount(input.reserveUsdc)} `
    + `(payments.maxReserveAmountUsdc): ${formatUsdcAmount(needed)} needed, ${formatUsdcAmount(input.availableUsdc)} available. `
    + `Deposit at least ${formatUsdcAmount(needed - input.availableUsdc)} more (antseed buyer deposit), `
    + 'or lower payments.maxReserveAmountUsdc and restart the buyer'
}

/** What `verifier run` found before it started, with the causes its health snapshot names (`health.ts`). */
export interface PreRunProblems {
  problems: readonly string[]
  depositShortfall: string | null
  chainUnreadable: boolean
}

/** Stops a run before it sends anything. */
export class PreRunError extends Error {
  readonly depositShortfall: string | null
  readonly code: string | undefined
  constructor(found: PreRunProblems) {
    super(
      `verifier run stopped before sending any request: ${found.problems.length} problem(s) on the auditor's side:\n`
      + found.problems.map((problem) => `  - ${problem}`).join('\n'),
    )
    this.name = 'PreRunError'
    this.depositShortfall = found.depositShortfall
    this.code = found.chainUnreadable ? 'RPC_UNAVAILABLE' : undefined
  }
}

/** The error that stops a run, listing every problem found before it started. */
export function preRunError(problems: readonly string[], causes: Partial<Omit<PreRunProblems, 'problems'>> = {}): PreRunError {
  return new PreRunError({ depositShortfall: null, chainUnreadable: false, ...causes, problems })
}
