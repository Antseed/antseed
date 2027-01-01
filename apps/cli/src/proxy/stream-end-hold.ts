import { isStreamError, isStreamErrorType, parseJsonObject, parseSseBlock, SseBlockScanner, type ParsedSseEvent, type ServiceApiProtocol } from '@antseed/api-adapter'
import { SELLER_DID_NOT_FINISH, streamErrorEvent, type StreamError } from '../http/stream-interruption.js'
import { asObject, choiceKey, clientReadsFailure, clientSkipsEvent, endsStream, isDoneMarker, isStopReason, type Json } from './response-quality.js'

/** The most characters kept of an event that is not complete and of what is held back: what the buyer buffers of a stream it does not pass on. */
const MAX_HELD_CHARS = 16 * 1024 * 1024
export const HELD_STREAM_LIMIT: StreamError = { code: 'buyer_stream_limit', message: 'Response exceeded local stream buffer limit' }

/** An event's data as one JSON object, if it is one, and whether it is cut or broken JSON, on which SDKs throw before they read any error event after it. */
function readData(data: string): { whole: Json | null; broken: boolean } {
  try {
    return { whole: asObject(JSON.parse(data)), broken: false }
  } catch {
    return { whole: null, broken: data.trim() !== '' && !data.trimStart().startsWith('[DONE]') }
  }
}

/**
 * Whether a line is one whole JSON object as `data`: no event over several lines starts with one, so it needs none of
 * what follows. Messages clients go by an event's name, which may still come, unless the object has its type; an error
 * needs its name all the same.
 */
function isObjectLine(protocol: ServiceApiProtocol, line: string): boolean {
  if (!line.startsWith('data:') || !line.trimEnd().endsWith('}')) return false
  const object = parseJsonObject(line.slice('data:'.length).replace(/^ /, ''))
  return object !== null && (protocol !== 'anthropic-messages' || (typeof object['type'] === 'string' && !isStreamError(object)))
}

/**
 * What a complete event is to a client of `protocol`: its end (`[DONE]`, or a last event by its name or its data, of
 * any protocol), the end of some choices of a chat answer (their finish reason), or a failure. `whole`: its data as
 * one object. An event that the client skips ends nothing, but a failure in it is still the seller's.
 * It says nothing of whether the seller's stream ended as its protocol says: that is `SseStreamTracker`.
 */
function endingForClient(protocol: ServiceApiProtocol, { event: eventName, data }: ParsedSseEvent, whole: Json | null): 'end' | 'choices' | 'failure' | null {
  const name = eventName?.trim()
  // Some clients read each data line on its own, or go by the name alone.
  const lines = whole ? [] : data.split('\n')
  if (lines.some((line) => isDoneMarker(protocol, line))) return 'end'
  if (isStreamErrorType(name) || (whole && isStreamError(whole))) return 'failure'
  if (clientSkipsEvent(protocol, name)) return null
  const events: Json[] = [{ ...whole, type: name }, ...(whole ? [whole] : lines.flatMap<Json>((line) => parseJsonObject(line) ?? []))]
  if (events.some((event) => endsStream(event, null))) return 'end'
  if (!events.some((event) => choicesOf(event).some(isFinished))) return null
  return whole ? 'choices' : 'end'
}

function choicesOf(event: Json): Json[] {
  return Array.isArray(event['choices']) ? event['choices'].flatMap<Json>((choice) => asObject(choice) ?? []) : []
}

function isFinished(choice: Json): boolean {
  return isStopReason(choice['finish_reason'])
}

export interface StreamEndHoldOptions {
  /** Gives each event as the client gets it, from its text and its fields as they were read (`whole`: its data as one object). */
  rewrite?: (block: string, event: ParsedSseEvent | null, whole: Json | null) => string
  /** Whether an event whose JSON is broken is a failure, unless the client skips it (default). Else it passes on as it is. */
  failsOnBroken?: boolean
  /**
   * Whether the client is told of a failure by one of the buyer's own error events (default). Else only the seller's
   * tell it: when it was not `told`, its reader breaks the stream off.
   */
  tellsFailures?: boolean
}

/**
 * Passes a stream on to a client of `protocol` event by event, and holds back its end, with all that comes after,
 * until its reader knows how the stream went on. Of a chat answer with several choices, those of which nothing is held
 * go on passing while the end of another is. A comment passes on at once, ahead of an event it is in, until something
 * is held back. So does a data line that is one JSON object: a seller may send one per line, with no blank line between
 * them. The client is told of one failure at most, and nothing after it. Line breaks come out as LF.
 */
export class StreamEndHold {
  private readonly rewrite: NonNullable<StreamEndHoldOptions['rewrite']>
  private readonly failsOnBroken: boolean
  private readonly tellsFailures: boolean
  /** The stream failed, and nothing more of it passes on. */
  failed = false
  /** An error event that the client can read told it so. */
  told = false
  /** It failed because more had to be kept than `MAX_HELD_CHARS`. */
  overflowed = false
  /** It failed because an event could not be read. */
  broken = false
  /** An event of the stream itself said that it failed. */
  sawFailure = false
  /** It had an event, so it is one whatever its content type says. */
  sawEvent = false
  private scanner = new SseBlockScanner(true, (line) => isObjectLine(this.protocol, line))
  private readonly decoder = new TextDecoder()
  /** The end of the whole stream is held back. */
  private ended = false
  /** The choices of a chat answer in an event that is held back, by `choiceKey`: all that follows of them waits too. */
  private readonly heldChoices = new Set<string>()
  private held = ''
  /** What passed on last is a data line that has no blank line after it yet. */
  private passedLine = false
  /** The same of what was held back last. */
  private heldLine = false

  constructor(private readonly protocol: ServiceApiProtocol, options: StreamEndHoldOptions = {}) {
    this.rewrite = options.rewrite ?? ((block) => `${block}\n\n`)
    this.failsOnBroken = options.failsOnBroken ?? true
    this.tellsFailures = options.tellsFailures ?? true
  }

  /** What of the stream passes on now. A failure in `chunk` is told as `toldAs`, when that is given. */
  push(chunk: Uint8Array, toldAs?: StreamError): string {
    if (this.failed) return ''
    let out = ''
    for (const piece of this.scanner.push(this.decoder.decode(chunk, { stream: true }))) {
      const isLine = piece.endsWith('\n')
      if (piece === '\n' && (this.heldLine || this.passedLine)) {
        out += this.closeLine()
        continue
      }
      if (isLine && !piece.startsWith('data:')) {
        // A comment, or the blank line after one.
        if (!this.scanner.dropComments) out += piece
        continue
      }
      const block = isLine ? piece.slice(0, -1) : piece
      const event = parseSseBlock(block)
      // What only ends the event of the line before it, such as an `id`.
      const endsLine = event === null || event.data.trim() === ''
      // The SDKs of a client that asked for the hold read one object per event.
      if (this.failsOnBroken && !endsLine) out += this.closeLine()
      const { whole, broken } = event ? readData(event.data) : { whole: null, broken: false }
      const ending = event && endingForClient(this.protocol, event, whole)
      if (event) this.sawEvent = true
      if (event && ending === 'failure') {
        this.sawFailure = true
        return out + (toldAs ? this.fail(toldAs) : this.passFailure(block, event, whole))
      }
      if (this.failsOnBroken && broken && !clientSkipsEvent(this.protocol, event?.event)) {
        this.broken = true
        return out + this.fail(SELLER_DID_NOT_FINISH)
      }
      if (ending === 'end') this.ended = true
      const holding = this.scanner.dropComments ||= ending === 'end' || ending === 'choices'
      const text = this.rewrite(block, event, whole)
      const passes = !holding || (ending === null && whole && this.goesOn(whole)) || (endsLine && this.passedLine && !this.heldLine)
      if (passes) {
        out += isLine ? text.slice(0, -1) : text
        this.passedLine = isLine
        this.heldLine = false
      } else if (event || this.heldLine) {
        this.held += isLine ? text.slice(0, -1) : text
        this.heldLine = isLine
        for (const choice of whole ? choicesOf(whole) : []) this.heldChoices.add(choiceKey(choice['index']))
      }
    }
    if (this.held.length + this.scanner.pendingLength <= MAX_HELD_CHARS) return out
    this.overflowed = true
    return out + this.fail(HELD_STREAM_LIMIT)
  }

  /** Ends the event of a line that came out on its own: what of that passes on. */
  private closeLine(): string {
    if (this.heldLine) {
      this.held += '\n'
      this.heldLine = false
      return ''
    }
    if (!this.passedLine) return ''
    this.passedLine = false
    return '\n'
  }

  /** Whether an event is only of choices of which nothing is held back. */
  private goesOn(event: Json): boolean {
    const choices = choicesOf(event)
    return !this.ended && choices.length > 0 && choices.every((choice) => !this.heldChoices.has(choiceKey(choice['index'])))
  }

  /**
   * The stream ended well: what was held back, and a last event that was not complete. A client that asked for the hold
   * also gets the blank line that a last data line of one object lacks: SDKs drop an event without it.
   */
  release(): string {
    if (this.failed) return ''
    const closed = this.failsOnBroken ? this.closeLine() : ''
    const rest = (this.scanner.flush() ?? '') + this.decoder.decode()
    const end = this.failsOnBroken && isObjectLine(this.protocol, rest) ? '\n\n' : ''
    const out = closed + this.held + rest + end
    this.held = ''
    return out
  }

  /** The stream failed: an error event in place of what was held back, unless it failed already or `tellsFailures` is false. */
  fail(error: StreamError): string {
    if (this.failed) return ''
    this.noteFailure(this.tellsFailures)
    if (!this.told) return ''
    const block = streamErrorEvent(this.protocol, error).trimEnd()
    const event = parseSseBlock(block)
    return this.closeLine() + this.rewrite(block, event, event && parseJsonObject(event.data))
  }

  /** As `fail`, once nothing more comes: a last event that tells of the failure itself, and only lacks its blank line, passes on instead. */
  failAtEnd(error: StreamError): string {
    const block = this.failed ? null : this.scanner.flush()
    const event = block === null ? null : parseSseBlock(block)
    const whole = event && parseJsonObject(event.data)
    return block !== null && event && whole && clientReadsFailure(this.protocol, event.event, whole) ? this.passFailure(block, event, whole) : this.fail(error)
  }

  /** The seller's own failure event, or one of the buyer's, when it may tell the client, for one that clients would skip or could not read. */
  private passFailure(block: string, event: ParsedSseEvent, whole: Json | null): string {
    const readable = whole !== null && clientReadsFailure(this.protocol, event.event, whole)
    if (!readable && this.tellsFailures) return this.fail(SELLER_DID_NOT_FINISH)
    this.noteFailure(readable)
    return this.closeLine() + this.rewrite(block, event, whole)
  }

  private noteFailure(told: boolean): void {
    this.failed = true
    this.told = told
    this.held = ''
    this.heldLine = false
    this.scanner = new SseBlockScanner()
  }
}
