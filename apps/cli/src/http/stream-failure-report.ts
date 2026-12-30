import type * as http from 'node:http'
import { Transform } from 'node:stream'
import type { ServiceApiProtocol } from '@antseed/api-adapter'
import { isSseContentType } from '../proxy/response-quality.js'
import { StreamEndHold } from '../proxy/stream-end-hold.js'
import { addStreamErrorTrailer, type StreamError } from './stream-interruption.js'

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

  /** Passes all of `reply` on. `failure`, asked once it has ended, says how it failed; `breakOff` is called when nothing can tell the client. */
  pipe(reply: http.IncomingMessage, failure: () => StreamError | null, breakOff: () => void): void {
    const { hold, res } = this
    let error: StreamError | null = null
    // Listens before the pipe does, which ends `res`.
    reply.once('end', () => {
      error = failure()
      if (error && !hold && !addStreamErrorTrailer(res, error)) breakOff()
    })
    if (!hold) {
      reply.pipe(res)
      return
    }
    reply.pipe(new Transform({
      transform: (chunk: Buffer, _encoding, done) => done(null, this.pass(chunk)),
      flush: (done) => done(null, this.lastOf(hold, error)),
    })).pipe(res)
  }

  private lastOf(hold: StreamEndHold, error: StreamError | null): Buffer {
    return Buffer.from(error ? hold.failAtEnd(error) : hold.release())
  }
}
