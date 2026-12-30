/** The chain could not be read, so nothing was audited. */
export class ChainUnreadableError extends Error {
  readonly code = 'RPC_UNAVAILABLE'
}
