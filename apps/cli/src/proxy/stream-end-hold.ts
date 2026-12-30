import { hasErrorDetail, isStreamError, isStreamErrorType, parseJsonObject, parseSseBlock, SseBlockScanner, type ParsedSseEvent, type ServiceApiProtocol } from '@antseed/api-adapter'
import { SELLER_DID_NOT_FINISH, streamErrorEvent, type StreamError } from '../http/stream-interruption.js'
import { asObject, endsStream, isStopReason, type Json } from './response-quality.js'

/** The most characters kept of an event that is not complete and of what is held back: what the buyer buffers of a stream it does not pass on. */
const MAX_HELD_CHARS = 16 * 1024 * 1024
export const HELD_STREAM_LIMIT: StreamError = { code: 'buyer_stream_limit', message: 'Response exceeded local stream buffer limit' }

/**
 * What a complete event is to a client that reads the stream, whatever its protocol: its end (`[DONE]`, any
 * choice's finish reason, or a last event by its name or its data), or a failure. `whole`: its data as one object.
 * It says nothing of whether the seller's stream ended as its protocol says: that is `SseStreamTracker`.
 */
function endingForClient({ event: eventName, data }: ParsedSseEvent, whole: Json | null): 'end' | 'failure' | null {
  const name = eventName?.trim()
  if (data.trimStart().startsWith('[DONE]')) return 'end'
  if (isStreamErrorType(name) || (whole && isStreamError(whole))) return 'failure'
  // Some clients read each data line on its own, or go by the name alone.
  const lines = whole ? [] : data.split('\n').map((line) => line.trim())
  if (lines.includes('[DONE]')) return 'end'
  const events: Json[] = [{ ...whole, type: name }, ...(whole ? [whole] : lines.flatMap<Json>((line) => parseJsonObject(line) ?? []))]
  const ends = events.some((event) => endsStream(event, null)
    || (Array.isArray(event['choices']) && event['choices'].some((choice) => isStopReason(asObject(choice)?.['finish_reason']))))
  return ends ? 'end' : null
}

/**
 * Whether a client of `protocol` reads this event as a failure, and one that says something: its data is a JSON object
 * with an `error`, or over Responses also a failure by its `type`, and its fields are not all empty. Over Messages the
 * event has to be named exactly `error`. A seller whose upstream broke off sends plain text instead, which is no error
 * of any protocol.
 */
function clientReadsFailure(protocol: ServiceApiProtocol, { event: name, data }: ParsedSseEvent): boolean {
  const event = parseJsonObject(data)
  if (!event) return false
  if (protocol === 'anthropic-messages') return name === 'error' && hasErrorDetail(event['error'])
  if (hasErrorDetail(event['error'])) return true
  return protocol === 'openai-responses' && isStreamErrorType(event['type'])
    && [event['message'], event['code'], event['response']].some((part) => hasErrorDetail(part))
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
 * Line breaks come out as LF; `rewrite` gives each event as the client gets it. An event whose JSON is broken is a
 * failure, unless `failsOnBroken` is false: it then passes on as it is.
 */
export class StreamEndHold {
  /** The client was told that the stream failed. */
  failed = false
  /** It failed because more had to be kept than `MAX_HELD_CHARS`. */
  overflowed = false
  /** It failed because an event could not be read. */
  broken = false
  /** It had an event, so it is one whatever its content type says. */
  sawEvent = false
  private scanner = new SseBlockScanner()
  private readonly decoder = new TextDecoder()
  private holding = false
  private held = ''

  constructor(
    private readonly protocol: ServiceApiProtocol,
    private readonly rewrite: (block: string) => string = (block) => `${block}\n\n`,
    private readonly failsOnBroken = true,
  ) {}

  /** What of the stream passes on now. A failure in `chunk` is told as `toldAs`, when that is given. */
  push(chunk: Uint8Array, toldAs?: StreamError): string {
    if (this.failed) return ''
    let out = ''
    for (const block of this.scanner.push(this.decoder.decode(chunk, { stream: true }))) {
      const event = parseSseBlock(block)
      const whole = event && parseJsonObject(event.data)
      const ending = event && endingForClient(event, whole)
      if (event) this.sawEvent = true
      if (event && ending === 'failure') return out + (toldAs ? this.fail(toldAs) : this.passFailure(block, event))
      if (this.failsOnBroken && event && !whole && isBroken(event.data)) {
        this.broken = true
        return out + this.fail(SELLER_DID_NOT_FINISH)
      }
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

  /** As `fail`, once nothing more comes: a last event that tells of the failure itself, and only lacks its blank line, passes on instead. */
  failAtEnd(error: StreamError): string {
    const block = this.failed ? null : this.scanner.flush()
    const event = block === null ? null : parseSseBlock(block)
    return block !== null && event && clientReadsFailure(this.protocol, event) ? this.passFailure(block, event) : this.fail(error)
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
