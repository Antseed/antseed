/**
 * Keeps a translated stream alive while the seller is silent. Some sellers write a whole tool call's
 * arguments in one chunk at the end, and a client gives up on a stream that sends nothing for its idle
 * timeout (Codex: 5 minutes, then it sends the whole turn again). After `intervalMs` without a write to
 * the client, this writes the adapter's keep-alive event, an event the client's protocol defines that
 * changes nothing in the answer.
 *
 * Seller activity and client writes are tracked separately: seller frames that translate to no client
 * output still reset the `maxSilenceMs` seller-silence ceiling (matching the buyer/relay stream idle
 * timeout) without delaying the next client keep-alive. After `maxSilenceMs` without a seller byte it
 * stops, so a seller that died mid-answer is left to the client's own idle timeout; the next seller
 * byte starts it again.
 */
export interface StreamKeepAlive {
  /** Bytes arrived from the seller: reset the silence ceiling without delaying the next client keep-alive. */
  sellerActivity(): void
  /** Bytes were written to the client: the next keep-alive waits a full interval. */
  clientWrite(): void
  /** The stream ended: nothing more is written. */
  stop(): void
}

export const DEFAULT_STREAM_KEEP_ALIVE_MS = 15_000
/** Longer than any live silence seen before a whole tool call (about 15 minutes), short of keeping a dead seller's stream open for good. */
export const DEFAULT_STREAM_KEEP_ALIVE_MAX_SILENCE_MS = 20 * 60_000

export function startStreamKeepAlive(
  keepAlive: () => Uint8Array | null,
  write: (bytes: Uint8Array) => boolean,
  intervalMs: number,
  maxSilenceMs = DEFAULT_STREAM_KEEP_ALIVE_MAX_SILENCE_MS,
): StreamKeepAlive {
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let silentSince = Date.now()

  const clear = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
  }
  const arm = (): void => {
    clear()
    if (stopped) return
    timer = setTimeout(() => {
      timer = null
      if (stopped) return
      if (Date.now() - silentSince >= maxSilenceMs) return
      const bytes = keepAlive()
      if (bytes && bytes.length > 0 && !write(bytes)) {
        stopped = true
        return
      }
      arm()
    }, intervalMs)
    timer.unref?.()
  }

  arm()
  return {
    sellerActivity() {
      silentSince = Date.now()
      if (!timer) arm()
    },
    clientWrite() {
      arm()
    },
    stop() {
      stopped = true
      clear()
    },
  }
}
