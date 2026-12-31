/** A line that starts an event with data, also after a byte order mark. In Latin-1, one character per byte. */
const STARTS = ['data:', 'event:', '\u00ef\u00bb\u00bfdata:', '\u00ef\u00bb\u00bfevent:']
const LONGEST_START = Math.max(...STARTS.map((start) => start.length))

/**
 * Finds where an event stream starts in a body whose content type says that it is none, however the body is split:
 * at its first line with a `data` or `event` field. SDKs read a stream whatever its type. JSON, plain text or audio
 * has no such line, and passes on byte for byte.
 */
export class SseStart {
  /** The next byte starts a line. */
  private atLineStart = true
  /** The start of a line that may still turn out to be such a one. */
  private kept: Uint8Array = new Uint8Array(0)

  /** `before`: what is no event stream. `events`: the stream from its start on, once it has one; nothing more may be pushed then. */
  push(chunk: Uint8Array): { before: Uint8Array; events: Uint8Array | null } {
    const bytes = this.kept.length > 0 ? Buffer.concat([this.kept, chunk]) : Buffer.from(chunk)
    this.kept = new Uint8Array(0)
    for (let at = 0; at <= bytes.length; at += 1) {
      if (this.atLineStart) {
        const line = bytes.toString('latin1', at, at + LONGEST_START)
        if (STARTS.some((start) => line.startsWith(start))) return { before: bytes.subarray(0, at), events: bytes.subarray(at) }
        if (STARTS.some((start) => start.startsWith(line))) {
          this.kept = bytes.subarray(at)
          return { before: bytes.subarray(0, at), events: null }
        }
      }
      this.atLineStart = bytes[at] === 0x0a || bytes[at] === 0x0d
    }
    return { before: bytes, events: null }
  }

  /** The body has ended: what was kept of it. */
  flush(): Uint8Array {
    const { kept } = this
    this.kept = new Uint8Array(0)
    return kept
  }
}
