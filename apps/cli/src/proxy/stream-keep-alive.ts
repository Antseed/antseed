/**
 * Keeps a translated stream alive while the seller is silent. Some sellers write a whole tool call's
 * arguments in one chunk at the end, and a client gives up on a stream that sends nothing for its idle
 * timeout (Codex: 5 minutes, then it sends the whole turn again). After `intervalMs` without a write to
 * the client, this writes the adapter's keep-alive event, an event the client's protocol defines that
 * changes nothing in the answer.
 *
 * It only writes to the client: the seller's stream, and the node's own stall detection on it, are
 * untouched. After `maxSilenceMs` without a seller byte it stops, so a seller that died mid-answer is left
 * to the client's own idle timeout, as before; the next seller byte starts it again.
 */
export interface StreamKeepAlive {
  /** Something was just written to the client: the silence starts again. */
  touch(): void
  /**
   * The seller sent a frame, whether or not it gave the client anything (a ping, or text translation holds
   * back): the seller is alive, so the ceiling starts again, and keep-alives stopped by it start again.
   */
  heard(): void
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
      if (bytes && bytes.length > 0 && !write(bytes)) return
      arm()
    }, intervalMs)
    timer.unref?.()
  }

  arm()
  return {
    touch() {
      silentSince = Date.now()
      arm()
    },
    heard() {
      silentSince = Date.now()
      if (timer === null) arm()
    },
    stop() {
      stopped = true
      clear()
    },
  }
}
