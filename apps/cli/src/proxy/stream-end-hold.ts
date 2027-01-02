import { parseJsonObject, parseSseBlock, SseLineScanner, type ServiceApiProtocol } from '@antseed/api-adapter'
import { isLastFrame } from './response-quality.js'

/** What an event that ends an answer has in it, to parse only those that may. */
const MAY_BE_LAST_FRAME = /\[DONE\]|message_stop|response\.(?:completed|incomplete)/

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
  /** The lines of the event being read. */
  private event: string[] = []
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
    this.event = []
    this.ended = false
  }

  /** The current line has ended. Says whether all up to its end can pass on. */
  private endLine(): boolean {
    const line = this.line
    this.line = ''
    if (line.startsWith(':')) return this.event.length === 0
    if (line !== '') {
      this.event.push(line)
      // Some sellers send one object per line, with no blank line between them.
      if (!parseJsonObject(parseSseBlock(line)?.data ?? '')) return false
    }
    this.ended = this.isLastFrame()
    this.event = []
    return !this.ended
  }

  private isLastFrame(): boolean {
    const block = this.event.join('\n')
    if (!MAY_BE_LAST_FRAME.test(block)) return false
    const name = this.event.filter((line) => line.startsWith('event:')).at(-1)?.slice('event:'.length).trim() ?? ''
    return isLastFrame(this.api, name, parseSseBlock(block)?.data ?? '')
  }
}
