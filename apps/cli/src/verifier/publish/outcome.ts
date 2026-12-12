/** What one publisher did with one piece of work, for the command's summary and the E2E's assertions. */
export type PublishStatus =
  /** Sent and mined. */
  | 'sent'
  /** Already on chain (read before building, or right before sending). */
  | 'already'
  /** Another auditor's turn, or this auditor's has not started (`duty.ts`). */
  | 'not-on-duty'
  /** Nothing to send (no candidate, a result the rules leave out, or not yet possible). */
  | 'skipped'
  /** The last read or the eth_call refused it; nothing was sent. */
  | 'refused'

export interface PublishOutcome {
  status: PublishStatus
  reason: string
  transactionHash?: string
}

export const outcome = (status: PublishStatus, reason: string, transactionHash?: string): PublishOutcome => (
  transactionHash ? { status, reason, transactionHash } : { status, reason }
)

/** A revert's custom error name, or its message, short. */
export function revertReason(error: unknown, errorName: (error: unknown) => string | null): string {
  const name = errorName(error)
  if (name) return name
  const message = error instanceof Error ? error.message : String(error)
  return message.length > 200 ? `${message.slice(0, 200)}…` : message
}
