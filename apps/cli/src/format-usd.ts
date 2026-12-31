/** Up to 4 decimals; a sub-cent price keeps two significant digits so it never reads $0. */
export function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toLocaleString('en-US', { maximumSignificantDigits: 2 })}`
  return `$${Math.round(value * 10_000) / 10_000}`
}
