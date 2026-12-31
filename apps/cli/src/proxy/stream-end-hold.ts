import { isStreamError, isStreamErrorType, parseJsonObject, parseSseBlock, SseBlockScanner, type ParsedSseEvent, type ServiceApiProtocol } from '@antseed/api-adapter'
import { SELLER_DID_NOT_FINISH, streamErrorEvent, type StreamError } from '../http/stream-interruption.js'
import { asObject, clientReadsFailure, clientSkipsEvent, clientStopsAtDone, endsStream, isStopReason, type Json } from './response-quality.js'

/** The most characters kept of an event that is not complete and of what is held back: what the buyer buffers of a stream it does not pass on. */
const MAX_HELD_CHARS = 16 * 1024 * 1024
export const HELD_STREAM_LIMIT: StreamError = { code: 'buyer_stream_limit', message: 'Response exceeded local stream buffer limit' }

/**
 * What a complete event is to a client of `protocol`: its end (`[DONE]`, any choice's finish reason, or a last event
 * by its name or its data, of any protocol), or a failure. `whole`: its data as one object. An event that the client
 * skips ends nothing, but a failure in it is still the seller's.
 * It says nothing of whether the seller's stream ended as its protocol says: that is `SseStreamTracker`.
 */
function endingForClient(protocol: ServiceApiProtocol, { event: eventName, data }: ParsedSseEvent, whole: Json | null): 'end' | 'failure' | null {
  const name = eventName?.trim()
  const stopsAtDone = clientStopsAtDone(protocol)
  if (stopsAtDone && data.trimStart().startsWith('[DONE]')) return 'end'
  if (isStreamErrorType(name) || (whole && isStreamError(whole))) return 'failure'
  if (clientSkipsEvent(protocol, name)) return null
  // Some clients read each data line on its own, or go by the name alone.
  const lines = whole ? [] : data.split('\n').map((line) => line.trim())
  if (stopsAtDone && lines.includes('[DONE]')) return 'end'
  const events: Json[] = [{ ...whole, type: name }, ...(whole ? [whole] : lines.flatMap<Json>((line) => parseJsonObject(line) ?? []))]
  const ends = events.some((event) => endsStream(event, null)
    || (Array.isArray(event['choices']) && event['choices'].some((choice) => isStopReason(asObject(choice)?.['finish_reason']))))
  return ends ? 'end' : null
}

/** Whether an event's data is cut or broken JSON, on which SDKs throw before they read any error event after it. */
function isBroken(data: string): boolean {
  if (data.trim() === '' || data.trimStart().startsWith('[DONE]')) return false
  try {
    JSON.parse(data)
    return false
  } catch {
    return true
  }
}

/**
 * Passes a stream on to a client of `protocol` event by event, and holds back its end, with all that comes after,
 * until its reader knows how the stream went on. The client is told of one failure at most, and nothing after it.
 * Line breaks come out as LF; `rewrite` gives each event as the client gets it, from its text and its fields as they
 * were read (`whole`: its data as one object). An event whose JSON is broken is a failure, unless the client skips it
 * or `failsOnBroken` is false: it then passes on as it is.
 */
export class StreamEndHold {
  /** The client was told that the stream failed. */
  failed = false
  /** It failed because more had to be kept than `MAX_HELD_CHARS`. */
  overflowed = false
  /** It failed because an event could not be read. */
  broken = false
  /** An event of the stream itself said that it failed. */
  sawFailure = false
  /** It had an event, so it is one whatever its content type says. */
  sawEvent = false
  private scanner = new SseBlockScanner()
  private readonly decoder = new TextDecoder()
  private holding = false
  private held = ''

  constructor(
    private readonly protocol: ServiceApiProtocol,
    private readonly rewrite: (block: string, event: ParsedSseEvent | null, whole: Json | null) => string = (block) => `${block}\n\n`,
    private readonly failsOnBroken = true,
  ) {}

  /** What of the stream passes on now. A failure in `chunk` is told as `toldAs`, when that is given. */
  push(chunk: Uint8Array, toldAs?: StreamError): string {
    if (this.failed) return ''
    let out = ''
    for (const block of this.scanner.push(this.decoder.decode(chunk, { stream: true }))) {
      const event = parseSseBlock(block)
      const whole = event && parseJsonObject(event.data)
      const ending = event && endingForClient(this.protocol, event, whole)
      if (event) this.sawEvent = true
      if (event && ending === 'failure') {
        this.sawFailure = true
        return out + (toldAs ? this.fail(toldAs) : this.passFailure(block, event, whole))
      }
      if (this.failsOnBroken && event && !whole && !clientSkipsEvent(this.protocol, event.event) && isBroken(event.data)) {
        this.broken = true
        return out + this.fail(SELLER_DID_NOT_FINISH)
      }
      if (ending === 'end') this.holding = this.scanner.dropComments = true
      if (!this.holding) out += this.rewrite(block, event, whole)
      else if (event) this.held += this.rewrite(block, event, whole)
    }
    if (this.held.length + this.scanner.pendingLength <= MAX_HELD_CHARS) return out
    this.overflowed = true
    return out + this.fail(HELD_STREAM_LIMIT)
  }

  /** The stream ended well: what was held back, and a last event that was not complete. */
  release(): string {
    if (this.failed) return ''
    const rest = this.held + (this.scanner.flush() ?? '') + this.decoder.decode()
    this.held = ''
    return rest
  }

  /** The stream failed: an error event in place of what was held back, unless the client was told already. */
  fail(error: StreamError): string {
    if (this.failed) return ''
    this.noteFailure()
    const block = streamErrorEvent(this.protocol, error).trimEnd()
    const event = parseSseBlock(block)
    return this.rewrite(block, event, event && parseJsonObject(event.data))
  }

  /** As `fail`, once nothing more comes: a last event that tells of the failure itself, and only lacks its blank line, passes on instead. */
  failAtEnd(error: StreamError): string {
    const block = this.failed ? null : this.scanner.flush()
    const event = block === null ? null : parseSseBlock(block)
    const whole = event && parseJsonObject(event.data)
    return block !== null && event && whole && clientReadsFailure(this.protocol, event.event, whole) ? this.passFailure(block, event, whole) : this.fail(error)
  }

  /** The seller's own failure event, or one of the buyer's for one that clients would skip or could not read. */
  private passFailure(block: string, event: ParsedSseEvent, whole: Json | null): string {
    if (!whole || !clientReadsFailure(this.protocol, event.event, whole)) return this.fail(SELLER_DID_NOT_FINISH)
    this.noteFailure()
    return this.rewrite(block, event, whole)
  }

  private noteFailure(): void {
    this.failed = true
    this.held = ''
    this.scanner = new SseBlockScanner()
  }
}
