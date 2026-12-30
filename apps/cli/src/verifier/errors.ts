/** The chain could not be read, so nothing was audited. */
export class ChainUnreadableError extends Error {
  readonly code = 'RPC_UNAVAILABLE'
}

/** The reference endpoint answered from another provider than the pinned ones. The message names it, so it stays in local logs (`healthMessage`). */
export class PinnedProviderMismatchError extends Error {
  constructor(model: string, provider: string, pinned: readonly string[]) {
    super(`reference endpoint served ${model} from provider ${provider}, outside the pinned providers ${pinned.join(', ')}`)
  }
}
