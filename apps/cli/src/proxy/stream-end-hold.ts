import { isStreamErrorType, parseJsonObject, parseSseBlock, SseBlockScanner, type ParsedSseEvent, type ServiceApiProtocol } from '@antseed/api-adapter'
import { SELLER_DID_NOT_FINISH, streamErrorEvent, type StreamError } from '../http/stream-interruption.js'
import { asObject, endsStream, isStopReason, tellsError, type Json } from './response-quality.js'

/** The most characters kept of an event that is not complete and of what is held back: what the buyer buffers of a stream it does not pass on. */
export const MAX_HELD_CHARS = 16 * 1024 * 1024
export const HELD_STREAM_LIMIT: StreamError = { code: 'buyer_stream_limit', message: 'Response exceeded local stream buffer limit' }

/**
 * What a complete event is to a client that reads the stream, whatever its protocol: its end (`[DONE]`, any
 * choice's finish reason, or a last event by its name or its data), or a failure. It says nothing of whether the
 * seller's stream ended as its protocol says: that is `SseStreamTracker`.
 */
function endingForClient({ event: eventName, data }: ParsedSseEvent): 'end' | 'failure' | null {
  const name = eventName?.trim()
  if (data.trimStart().startsWith('[DONE]')) return 'end'
  const whole = parseJsonObject(data)
  if (isStreamErrorType(name) || (whole && tellsError(whole))) return 'failure'
  // Some clients read each data line on its own, or go by the name alone.
  const lines = whole ? [] : data.split('\n').map((line) => line.trim())
  if (lines.includes('[DONE]')) return 'end'
  const events: Json[] = [{ ...whole, type: name }, ...(whole ? [whole] : lines.flatMap<Json>((line) => parseJsonObject(line) ?? []))]
  const ends = events.some((event) => endsStream(event, null)
    || (Array.isArray(event['choices']) && event['choices'].some((choice) => isStopReason(asObject(choice)?.['finish_reason']))))
  return ends ? 'end' : null
}

/**
 * Whether a client of `protocol` reads this event as a failure that says what went wrong: its data is a JSON object
 * with an `error`, in an event named `error` over Messages, or over Responses also one whose `type` is a failure's.
 * A seller whose upstream broke off sends plain text instead, which is no error of any protocol.
 */
export function clientReadsFailure(protocol: ServiceApiProtocol, { event: name, data }: ParsedSseEvent): boolean {
  const event = parseJsonObject(data)
  if (!event) return false
  if (protocol === 'openai-responses' && isStreamErrorType(event['type'])) return true
  return Boolean(event['error']) && (protocol !== 'anthropic-messages' || name?.trim() === 'error')
}

/**
 * Passes a stream on to a client of `protocol` event by event, and holds back its end, with all that comes after,
 * until its reader knows how the stream went on. The client is told of one failure at most, and nothing after it.
 * Line breaks come out as LF; `rewrite` gives each event as the client gets it.
 */
export class StreamEndHold {
  /** The client was told that the stream failed. */
  failed = false
  /** It failed because more had to be kept than `MAX_HELD_CHARS`. */
  overflowed = false
  /** It had an event, so it is one whatever its content type says. */
  sawEvent = false
  private scanner = new SseBlockScanner()
  private readonly decoder = new TextDecoder()
  private holding = false
  private held = ''

  constructor(
    private readonly protocol: ServiceApiProtocol,
    private readonly rewrite: (block: string) => string = (block) => `${block}\n\n`,
  ) {}

  /** What of the stream passes on now. A failure in `chunk` is told as `toldAs`, when that is given. */
  push(chunk: Uint8Array, toldAs?: StreamError): string {
    if (this.failed) return ''
    let out = ''
    for (const block of this.scanner.push(this.decoder.decode(chunk, { stream: true }))) {
      const event = parseSseBlock(block)
      const ending = event && endingForClient(event)
      if (event) this.sawEvent = true
      if (event && ending === 'failure') return out + (toldAs ? this.fail(toldAs) : this.passFailure(block, event))
      if (ending === 'end') this.holding = this.scanner.dropComments = true
      if (!this.holding) out += this.rewrite(block)
      else if (event) this.held += this.rewrite(block)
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
    return this.rewrite(streamErrorEvent(this.protocol, error).trimEnd())
  }

  /** The seller's own failure event, or one of the buyer's for one that clients would skip or could not read. */
  private passFailure(block: string, event: ParsedSseEvent): string {
    if (!clientReadsFailure(this.protocol, event)) return this.fail(SELLER_DID_NOT_FINISH)
    this.noteFailure()
    return this.rewrite(block)
  }

  private noteFailure(): void {
    this.failed = true
    this.held = ''
    this.scanner = new SseBlockScanner()
  }
}
