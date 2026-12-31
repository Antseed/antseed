import { parseSseBlock, type ParsedSseEvent, type ServiceApiProtocol } from '@antseed/api-adapter'
import { isBrokenCompletionEvent, isCompletionEvent, isDoneMarker } from './response-quality.js'

/** How a line starts that may belong to an event of a completion: also after a byte order mark. In Latin-1, one character per byte. */
const STARTS = ['data:', 'event:', '\u00ef\u00bb\u00bfdata:', '\u00ef\u00bb\u00bfevent:']
const LONGEST_START = Math.max(...STARTS.map((start) => start.length))
/** The most bytes kept of what may be an event. */
const MAX_KEPT_BYTES = 4 * 1024 * 1024
const DONE = '[DONE]'

/**
 * Finds where the event stream of a completion starts in a body whose content type says that it is none, however the
 * body is split: at its first event that is one of a completion (`isCompletionEvent`). SDKs read a stream whatever its
 * type. JSON, plain text or audio has no such event, and passes on byte for byte, also where a line looks like a field.
 */
export class SseStart {
  /** What may be such an event: the first `length` bytes. */
  private kept = Buffer.alloc(0)
  private length = 0
  /** How much of it was read for its lines. */
  private read = 0
  /** Where the line being read starts; null once it cannot be one of an event. */
  private line: number | null = 0
  /** Where the event being read starts. */
  private event: number | null = null
  /** The byte before was a CR: an LF now belongs to the same line break. */
  private afterCr = false
  /** How many bytes of events were read again at a further line of theirs. */
  private reread = 0
  /** The line being read is data of only blanks, and its start was too long to keep: a `[DONE]` in it may still come. */
  private blankLine = false
  /** The `event:` and `data:` lines since the last blank line, whatever stands between them: SDKs skip a line that is no field. Null when they are too long. */
  private fields: string | null = ''
  /** What may be an event was too long to keep: the rest of it, up to its blank line, is not read. */
  private skipping = false
  /** That happened, so some of an answer may have come before the stream that was found. */
  skippedEvent = false
  /** The stream was found at a `[DONE]` in a line whose start was passed on already. */
  startedInLine = false

  /** An event of a completion that its client cannot read came before the stream that was found. */
  brokenOpener = false

  /** `client`: the protocol its client reads it by. */
  constructor(private readonly client: ServiceApiProtocol | null = null) {}

  /** `before`: what is no event stream. `events`: the stream from its start on, once it has one; nothing more may be pushed then. */
  push(chunk: Uint8Array): { before: Uint8Array; events: Uint8Array | null } {
    this.append(chunk)
    const passed = this.blankLine ? this.readBlankLine() : 0
    if (this.startedInLine) return { before: this.take(passed), events: this.take(this.length) }
    if (this.blankLine) return { before: this.take(passed), events: null }
    for (; this.read < this.length; this.read += 1) {
      const byte = this.kept[this.read]
      const { afterCr } = this
      this.afterCr = byte === 0x0d
      if (byte !== 0x0a && byte !== 0x0d) continue
      if (!(byte === 0x0a && afterCr) && this.line !== null) {
        if (this.skipping) this.skipping = this.line !== this.read
        else if (this.endLine(this.line, this.read)) return this.found()
      }
      this.line = this.read + 1
    }
    if (this.event === null && this.line !== null && (this.skipping ? this.line < this.length : !this.mayStartEvent(this.line))) this.line = null
    const before = this.take(this.event ?? this.line ?? this.length)
    if (this.length <= MAX_KEPT_BYTES) return { before, events: null }
    // The last character may not be whole yet.
    const data = this.parse(0, this.length, true)?.data.trimStart() ?? ''
    // At a `[DONE]` apps stop reading, however long it is.
    if (data.startsWith(DONE)) return { before, events: this.take(this.length) }
    const line = this.line ?? this.length
    this.event = this.line = null
    this.fields = ''
    let end = this.length
    if (!DONE.startsWith(data)) {
      this.skipping = this.skippedEvent = true
      if (line === end) this.line = line
    } else if (/^(?:\u00ef\u00bb\u00bf)?data:/.test(this.kept.toString('latin1', line, line + LONGEST_START))) {
      this.blankLine = true
      end = this.readBlankLine(this.kept.indexOf(0x3a, line) + 1)
    } else if (end - line <= MAX_KEPT_BYTES) {
      this.line = end = line
    }
    return { before: Buffer.concat([before, this.take(end)]), events: null }
  }

  /** Reads on in a line of only blanks, up to what may be the start of a `[DONE]` or of a blank, and says how much of it can pass. */
  private readBlankLine(from = 0): number {
    // Any blank that `trimStart` removes. A character that is not whole yet is left out.
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(this.kept.subarray(from, this.length), { stream: true })
    const blanks = /^[^\S\r\n]*/.exec(text)![0]
    const at = from + Buffer.byteLength(blanks)
    const next = text.slice(blanks.length, blanks.length + DONE.length)
    if (DONE.startsWith(next) && next !== DONE) return at
    this.blankLine = false
    this.read = at
    this.startedInLine = next === DONE && isDoneMarker(this.client, DONE)
    // The line goes on with other data, unless it ends here.
    this.skipping = !/^[\r\n]/.test(next)
    this.skippedEvent ||= this.skipping && next !== DONE
    return at
  }

  /** The body has ended: what was kept of it, which may be an event that only lacks its last line break. */
  flush(): { before: Uint8Array; events: Uint8Array | null } {
    if (this.line !== null && this.endLine(this.line, this.length)) return this.found()
    if (this.event !== null && this.isCompletion(this.event, this.length)) return this.found()
    return { before: this.take(this.length), events: null }
  }

  /** Reads one line, and says whether it shows that its event is one of a completion: by its own data, by all there is of the event, or as the blank line after it. */
  private endLine(start: number, end: number): boolean {
    if (end === start) {
      const event = this.event
      const { fields } = this
      this.event = null
      this.fields = ''
      if (event !== null && this.isCompletion(event, end)) {
        this.event = event
        return true
      }
      // SDKs read an event that only has a name as one with empty data.
      const broken = fields ? parseSseBlock(fields) ?? parseSseBlock(`${fields}data:`) : null
      this.brokenOpener ||= broken !== null && isBrokenCompletionEvent(this.client, broken)
      return false
    }
    if (this.event !== null && !this.isField(start, end)) this.event = null
    if (!this.mayStartEvent(start, end)) return false
    if (this.fields !== null) {
      this.fields = this.fields.length + end - start > MAX_KEPT_BYTES ? null : `${this.fields}${this.kept.toString('utf8', start, end).replace(/^\ufeff/, '')}\n`
    }
    this.event ??= start
    if (this.isCompletion(start, end)) return true
    // Of a body with very many lines, only the blank line after an event says what the whole of it is.
    if (this.event === start || (this.reread += end - this.event) > MAX_KEPT_BYTES) return false
    return this.isCompletion(this.event, end)
  }

  private mayStartEvent(start: number, end?: number): boolean {
    const line = this.kept.toString('latin1', start, Math.min(end ?? this.length, start + LONGEST_START))
    return STARTS.some((field) => line.startsWith(field) || (end === undefined && field.startsWith(line)))
  }

  /** Whether a line can be one of an event, but for a byte order mark: any field, also one that no client reads, or a comment. Text has blanks in it. */
  private isField(start: number, end: number): boolean {
    const line = this.kept.subarray(start, end)
    const colon = line.indexOf(0x3a)
    return !line.subarray(0, colon === -1 ? line.length : colon).some((byte) => byte === 0x20 || byte === 0x09)
  }

  private isCompletion(start: number, end: number): boolean {
    const event = this.parse(start, end)
    return event !== null && isCompletionEvent(event)
  }

  private parse(start: number, end: number, stream = false): ParsedSseEvent | null {
    // It leaves out a byte order mark. Lines may end in a bare CR.
    return parseSseBlock(new TextDecoder().decode(this.kept.subarray(start, end), { stream }).replace(/\r\n?/g, '\n'))
  }

  private found(): { before: Uint8Array; events: Uint8Array } {
    const before = this.take(this.event ?? 0)
    return { before, events: this.take(this.length) }
  }

  private append(chunk: Uint8Array): void {
    const length = this.length + chunk.length
    if (length > this.kept.length) {
      const larger = Buffer.alloc(Math.max(length, 2 * this.length))
      this.kept.copy(larger, 0, 0, this.length)
      this.kept = larger
    }
    this.kept.set(chunk, this.length)
    this.length = length
  }

  /** Removes the first `count` bytes and returns a copy of them. */
  private take(count: number): Uint8Array {
    if (count === 0) return new Uint8Array(0)
    const taken = Buffer.from(this.kept.subarray(0, count))
    this.kept.copyWithin(0, count, this.length)
    this.length -= count
    this.read = Math.max(0, this.read - count)
    if (this.line !== null) this.line = Math.max(0, this.line - count)
    if (this.event !== null) this.event = Math.max(0, this.event - count)
    return taken
  }
}
