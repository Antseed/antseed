type Json = Record<string, unknown>

const QUOTE = 0x22
const COMMA = 0x2c
const COLON = 0x3a
const OPEN_BRACKET = 0x5b
const BACKSLASH = 0x5c
const CLOSE_BRACKET = 0x5d
const OPEN_BRACE = 0x7b
const CLOSE_BRACE = 0x7d

const FIELDS = new Set(['id', 'store', 'output', 'type', 'response', 'error'])
/** What one of these names can start with: an escape, or its first letter. */
const NAME_STARTS = new Set(['\\', ...[...FIELDS].map((name) => name.charAt(0))])
/** The longest one of these names can be: `"response"` with every letter escaped. */
const MAX_NAME_CHARS = 50
/** The longest value of one of them, and the longest number. A longer one is refused. */
const MAX_VALUE_CHARS = 64 * 1024
/** Deeper than any reply goes; one that goes deeper is refused. */
const MAX_DEPTH = 1_000
const SCALAR = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/
/** How much of a body is decoded at a time. */
const SLICE_BYTES = 64 * 1024

/**
 * Reads a Responses reply, or an event with one in it, that is too long to
 * buffer, as it arrives. Kept are the `id`, `store`, `output`, `type`,
 * `error` and `response` of the object, and the same fields of that `response`;
 * an array, and any other object, is left empty. Everything else is passed over and
 * never copied: an error there goes unseen, unless a bracket doesn't match.
 */
export class LongReplyReader {
  private readonly reply: Json = {}
  /** The reply's `response`, while that is read. */
  private response: Json | null = null
  /** The brackets that close the open ones, and how many are open. */
  private readonly closers = new Uint8Array(MAX_DEPTH)
  private depth = 0
  /** What comes next in the object whose fields are read; `first` is a name or its end. */
  private expects: 'start' | 'first' | 'name' | 'colon' | 'value' | 'next' | 'end' = 'start'
  /** The field being read. */
  private name = ''
  /** The JSON of the name or value being read; null for one that doesn't count. */
  private token: string | null = null
  private inString = false
  /** The next character of the string is escaped. */
  private escaped = false
  private failed = false

  push(text: string): void {
    let at = 0
    while (at < text.length && !this.failed) {
      if (this.inString) at = this.readString(text, at)
      else this.readOutsideString(text.charCodeAt(at), text, at++)
    }
  }

  /** The fields; null when what came is no whole JSON object. */
  finish(): Json | null {
    return !this.failed && this.expects === 'end' ? this.reply : null
  }

  /** Whether what is read is in a value that is passed over. */
  private get passing(): boolean {
    return this.depth > (this.response ? 2 : 1)
  }

  /** Reads to the end of the string, or of `text`, and returns where that is. */
  private readString(text: string, start: number): number {
    const quote = text.indexOf('"', start)
    const end = quote < 0 ? text.length : quote
    let slashes = end
    while (slashes > start && text.charCodeAt(slashes - 1) === BACKSLASH) slashes -= 1
    this.escaped = (end - slashes + (slashes === start && this.escaped ? 1 : 0)) % 2 === 1
    if (quote < 0) {
      this.keep(text, start, end)
      return end
    }
    this.keep(text, start, quote + 1)
    if (this.escaped) this.escaped = false
    else {
      this.inString = false
      if (!this.passing) this.endString()
    }
    return quote + 1
  }

  private readOutsideString(code: number, text: string, at: number): void {
    if (code === QUOTE) this.startString()
    else if (code === OPEN_BRACE || code === OPEN_BRACKET) this.open(code)
    else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) this.close(code)
    else if (this.passing) return
    else if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09) this.endScalar()
    else if (code === COLON) this.step('colon', 'value')
    else if (code === COMMA) {
      this.endScalar()
      this.step('next', 'name')
    } else if (this.expects === 'value') {
      this.token ??= ''
      this.keep(text, at, at + 1)
    } else this.failed = true
  }

  private step(from: 'colon' | 'next', to: 'value' | 'name'): void {
    if (this.expects === from) this.expects = to
    else this.failed = true
  }

  private startString(): void {
    this.inString = true
    if (this.passing) return
    if (this.token !== null || !['first', 'name', 'value'].includes(this.expects)) this.failed = true
    if (this.expects !== 'value' || FIELDS.has(this.name)) this.token = '"'
  }

  /** A string of the object whose fields are read has ended: a name, or a value. */
  private endString(): void {
    const text = this.token === null ? null : this.parse(this.token)
    this.token = null
    if (this.expects === 'value') this.set(text)
    else {
      this.name = typeof text === 'string' ? text : ''
      this.expects = 'colon'
    }
  }

  private endScalar(): void {
    if (this.token === null) return
    if (SCALAR.test(this.token)) this.set(this.parse(this.token))
    else this.failed = true
    this.token = null
  }

  private open(code: number): void {
    if (!this.passing) {
      if (this.expects === 'start' && code === OPEN_BRACE) this.expects = 'first'
      else if (this.expects === 'value' && this.token === null) {
        const value = code === OPEN_BRACE ? {} : []
        this.set(value)
        if (this.name === 'response' && !this.response && !Array.isArray(value)) {
          this.response = value
          this.expects = 'first'
        }
      } else this.failed = true
    }
    if (this.depth === MAX_DEPTH) this.failed = true
    this.closers[this.depth] = code === OPEN_BRACE ? CLOSE_BRACE : CLOSE_BRACKET
    this.depth += 1
  }

  private close(code: number): void {
    if (!this.passing) {
      this.endScalar()
      if (this.expects !== 'first' && this.expects !== 'next') this.failed = true
      this.expects = this.response ? 'next' : 'end'
      this.response = null
    }
    if (this.depth === 0 || this.closers[this.depth - 1] !== code) this.failed = true
    this.depth -= 1
  }

  /** Of two fields with one name the last counts, as in `JSON.parse`. */
  private set(value: unknown): void {
    if (FIELDS.has(this.name)) (this.response ?? this.reply)[this.name] = value
    this.expects = 'next'
  }

  private keep(text: string, start: number, end: number): void {
    if (this.token === null) return
    const isValue = this.expects === 'value'
    if (!isValue && this.token === '"' && !NAME_STARTS.has(text.charAt(start))) this.token = null
    else if (this.token.length + end - start <= (isValue ? MAX_VALUE_CHARS : MAX_NAME_CHARS)) this.token += text.slice(start, end)
    else {
      this.token = null
      if (isValue) this.failed = true
    }
  }

  private parse(token: string): unknown {
    try {
      return JSON.parse(token)
    } catch {
      this.failed = true
      return null
    }
  }
}

/** What `LongReplyReader` keeps of a body too long to parse whole; null when that is no Responses reply (it has no `output` array). */
export function topLevelResponse(body: Uint8Array): Json | null {
  const reader = new LongReplyReader()
  const decoder = new TextDecoder()
  for (let at = 0; at < body.length; at += SLICE_BYTES) reader.push(decoder.decode(body.subarray(at, at + SLICE_BYTES), { stream: true }))
  reader.push(decoder.decode())
  const reply = reader.finish()
  return Array.isArray(reply?.['output']) ? reply : null
}
