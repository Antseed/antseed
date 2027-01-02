import { parseJsonObject, parseSseBlock, SseLineScanner, type ServiceApiProtocol } from '@antseed/api-adapter'
import { isLastFrame } from './response-quality.js'

/** What an event that ends an answer has in it, to parse only those that may. */
const MAY_BE_LAST_FRAME = /\[DONE\]|message_stop|response\.(?:completed|incomplete)/

/** The most lines of one event that are kept and read. One with more is held if any line of it may be in a last frame. */
const MAX_EVENT_LINES = 1024

/**
 * Holds back the last frame of an SSE answer (`isLastFrame`, for the API its client uses) and all that comes after it,
 * until the buyer knows that the stream ended well: clients stop reading there, so they would never see a failure that
 * comes later. All before it passes on as soon as its event is whole, every byte as it came.
 */
export class StreamEndHold {
  private readonly lines = new SseLineScanner()
  /** What has not passed on yet, one character for each byte. */
  private held = ''
  private line = ''
  /** The lines of the event being read, up to `MAX_EVENT_LINES`. */
  private event: string[] = []
  private eventName = ''
  private mayBeLastFrame = false
  private ended = false

  constructor(private readonly api: ServiceApiProtocol | null) {}

  /** The bytes that can pass on now. */
  push(bytes: Uint8Array): Uint8Array {
    const text = Buffer.from(bytes).toString('latin1')
    // With nothing held, a first LF is the rest of a CRLF that came apart, or a blank line.
    let pass = this.held === '' && text.startsWith('\n') ? 1 : 0
    this.lines.push(text, (start, end, endsLine) => {
      if (this.ended) return
      this.line += text.slice(start, end)
      if (endsLine && this.endLine()) pass = end + (text.startsWith('\r\n', end) ? 2 : 1)
    })
    if (pass === 0) {
      this.held += text
      return new Uint8Array(0)
    }
    const passed = this.held + text.slice(0, pass)
    this.held = text.slice(pass)
    return Buffer.from(passed, 'latin1')
  }

  /** What was held back, once the stream ended well. */
  release(): Uint8Array {
    const held = Buffer.from(this.held, 'latin1')
    this.drop()
    return held
  }

  /** Forgets what was held back: the stream failed, and what is pushed next is read on its own. */
  drop(): void {
    this.held = ''
    this.line = ''
    this.startEvent()
    this.ended = false
  }

  private startEvent(): void {
    this.event = []
    this.eventName = ''
    this.mayBeLastFrame = false
  }

  /** The current line has ended. Says whether all up to its end can pass on. */
  private endLine(): boolean {
    const line = this.line
    this.line = ''
    if (line.startsWith(':')) return this.event.length === 0
    if (line !== '') {
      if (this.event.length < MAX_EVENT_LINES) this.event.push(line)
      if (line.startsWith('event:')) this.eventName = line.slice('event:'.length).trim()
      this.mayBeLastFrame ||= MAY_BE_LAST_FRAME.test(line)
      // Some sellers send one object per line, with no blank line between them.
      if (this.event.length === MAX_EVENT_LINES || !isWholeObject(line)) return false
    }
    this.ended = this.mayBeLastFrame && (this.event.length === MAX_EVENT_LINES
      || isLastFrame(this.api, this.eventName, parseSseBlock(this.event.join('\n'))?.data ?? ''))
    this.startEvent()
    return !this.ended
  }
}

/** Whether this line of an event has a whole JSON object as its data. Only one that looks like it is parsed. */
function isWholeObject(line: string): boolean {
  const data = line.startsWith('data:') ? line.slice('data:'.length).trim() : ''
  return data.startsWith('{') && data.endsWith('}') && parseJsonObject(data) !== null
}
