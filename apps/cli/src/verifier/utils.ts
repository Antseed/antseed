export function normalized(value: string): string {
  return value.trim().toLowerCase()
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

export function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs))
}

/**
 * Waits for `promise`, or settles by `onAbort` once `signal` aborts first, its listener removed either way. A promise
 * left behind by an already aborted signal has its own rejection handled, or Node ends the process on it (a wait for a
 * slot that the same abort cancels); one still racing keeps the handler it was given.
 */
function raceAbort<T, U>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort: (resolve: (value: U) => void, reject: (error: Error) => void) => void,
): Promise<T | U> {
  if (signal.aborted) {
    promise.catch(() => undefined)
    return new Promise<T | U>((resolve, reject) => onAbort(resolve, reject))
  }
  return new Promise<T | U>((resolve, reject) => {
    const stop = (): void => onAbort(resolve, reject)
    signal.addEventListener('abort', stop, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', stop); resolve(value) },
      (error: unknown) => { signal.removeEventListener('abort', stop); reject(error) },
    )
  })
}

/**
 * Waits for `promise`, or rejects with `message` once `signal` aborts: a queued task never holds its caller past the
 * abort. Without a signal it is the promise itself.
 */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined, message: string): Promise<T> {
  if (!signal) return promise
  return raceAbort<T, never>(promise, signal, (_resolve, reject) => reject(new Error(message)))
}

/**
 * What `promise` gives, or `fallback` once `signal` is aborted first: a wait the caller gives up on without failing. A
 * rejection is passed on. Unlike `untilAborted`, an abort resolves instead of rejecting.
 */
export function untilAbortedOr<T, U>(promise: Promise<T>, signal: AbortSignal, fallback: U): Promise<T | U> {
  return raceAbort<T, U>(promise, signal, (resolve) => resolve(fallback))
}

/** A seller's peer id as the verifier compares it: lower case, without `0x`. It does not trim. */
export function peerComparisonKey(peerId: string): string {
  return peerId.toLowerCase().replace(/^0x/, '')
}
