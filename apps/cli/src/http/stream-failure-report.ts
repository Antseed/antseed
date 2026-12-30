import type * as http from 'node:http'
import { parseSseBlock, SseBlockScanner, type ServiceApiProtocol } from '@antseed/api-adapter'
import { isSseContentType } from '../proxy/response-quality.js'
import { clientReadsFailure, MAX_HELD_CHARS } from '../proxy/stream-end-hold.js'
import { addStreamErrorTrailer, streamErrorEvent, type StreamError } from './stream-interruption.js'

/**
 * Tells the client of `res`, which passes on the buyer proxy's reply, that the reply failed: with the stream error
 * trailer, or, where `res` cannot carry one (HTTP/1.0), with an error event of its `protocol`. Made once the headers
 * of `res` are sent.
 */
export class StreamFailureReport {
  /** Reads what the client gets, to tell it of one failure only; null when no error event is ever sent. */
  private scanner: SseBlockScanner | null = null
  private readonly decoder = new TextDecoder()
  /** An event the client got already told it. */
  private told = false

  constructor(
    private readonly res: http.ServerResponse,
    contentType: http.OutgoingHttpHeader | undefined,
    private readonly protocol: ServiceApiProtocol | null,
  ) {
    if (!res.chunkedEncoding && protocol !== null && isSseContentType(String(contentType ?? ''))) this.scanner = new SseBlockScanner()
  }

  /** `chunk` of the reply goes to the client. */
  passed(chunk: Uint8Array): void {
    if (!this.scanner || !this.protocol || this.told) return
    for (const block of this.scanner.push(this.decoder.decode(chunk, { stream: true }))) {
      const event = parseSseBlock(block)
      if (event && clientReadsFailure(this.protocol, event)) this.told = true
    }
    // No error event is that long.
    if (this.scanner.pendingLength > MAX_HELD_CHARS) this.scanner = new SseBlockScanner()
  }

  /** Tells it, before the end of `res`. False when nothing can: the caller then has to break the reply off. */
  send(error: StreamError): boolean {
    if (addStreamErrorTrailer(this.res, error) || this.told) return true
    if (!this.scanner) return false
    // The blank line closes an event that was cut, so this one is read as its own.
    this.res.write(`\n\n${streamErrorEvent(this.protocol, error)}`)
    return true
  }
}
