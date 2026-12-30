import type * as http from 'node:http'
import type { ServiceApiProtocol } from '@antseed/api-adapter'
import { HELD_STREAM_LIMIT, StreamEndHold } from '../proxy/stream-end-hold.js'
import { addStreamErrorTrailer, isSseContentType, type StreamError } from './stream-interruption.js'

/**
 * Passes the buyer proxy's reply on to the client of `res`, and tells it when the reply failed: with the stream error
 * trailer, or, where `res` cannot carry one (HTTP/1.0), with an error event of its `protocol`. Clients read nothing
 * after a stream's end, so that one is then held back until the reply has ended. A reply whose length its `headers`
 * give passes on as it is. Made once the headers of `res` are sent.
 */
export class StreamFailureReport {
  private readonly hold: StreamEndHold | null

  constructor(
    private readonly res: http.ServerResponse,
    headers: http.OutgoingHttpHeaders,
    protocol: ServiceApiProtocol | null,
  ) {
    const answers = res.statusCode >= 200 && res.statusCode < 300
    // The client did not ask for the hold: events that no SDK reads stay as they are.
    const plain = !res.chunkedEncoding && headers['content-length'] === undefined
    this.hold = plain && answers && protocol !== null && isSseContentType(String(headers['content-type'] ?? ''))
      ? new StreamEndHold(protocol, undefined, false)
      : null
  }

  /** What of `chunk` goes to the client now. */
  pass(chunk: Buffer): Buffer {
    return this.hold ? Buffer.from(this.hold.push(chunk)) : chunk
  }

  /** Ends `res`, of a reply that failed with `error`. False when nothing can tell the client: the caller then has to break the reply off. */
  end(error: StreamError | null): boolean {
    if (this.hold) this.res.end(this.lastOf(this.hold, error))
    else if (error && !addStreamErrorTrailer(this.res, error)) return false
    else this.res.end()
    return true
  }

  /** The reply failed here, whatever the buyer says of it: more had to be held back than fits. The client was told so. */
  get overflow(): StreamError | null {
    return this.hold?.overflowed ? HELD_STREAM_LIMIT : null
  }

  /**
   * Passes all of `reply` on. `failure`, asked once it has ended, says how it failed, given its `overflow`; `breakOff`
   * is called when nothing can tell the client.
   */
  pipe(reply: http.IncomingMessage, failure: (overflow: StreamError | null) => StreamError | null, breakOff: () => void): void {
    const { hold, res } = this
    if (!hold) {
      // Listens before the pipe does, which ends `res`.
      reply.once('end', () => {
        const error = failure(null)
        if (error && !addStreamErrorTrailer(res, error)) breakOff()
      })
      reply.pipe(res)
      return
    }
    // Read as it arrives, not through a pipe that queues it, so that an overflow is known when the reply ends.
    reply.on('data', (chunk: Buffer) => {
      const now = this.pass(chunk)
      if (now.length === 0 || res.destroyed || res.write(now)) return
      reply.pause()
      res.once('drain', () => reply.resume())
    })
    reply.once('end', () => {
      const error = failure(this.overflow)
      if (!res.destroyed) this.end(error)
    })
  }

  private lastOf(hold: StreamEndHold, error: StreamError | null): Buffer {
    return Buffer.from(error ? hold.failAtEnd(error) : hold.release())
  }
}
